"""Bounded W3C WebKitGTK driver and fixed installed-app workflow candidates.

This file does not contain a test transport, store injection, model stub, or a
development frontend. Every action targets the actual installed release. A real
driver handshake and model run are still required to qualify these candidates.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import http.client
import json
import os
import re
import selectors
import signal
import socket
import subprocess
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast
from urllib.parse import quote

import installed_task_budget as task_budget
import installed_task_continuation as continuation
import installed_task_stages as task_stages
from desktop_qualification import FIXTURE_FILES, bounded_json, validate_vulkan_load, write_report
from installed_app_smoke import (
    descendants,
    isolated_environment,
    signal_descendants,
    stop_process,
)
from installed_faults import (
    LATEST_DRAFT,
    RECOVERABLE_DRAFT,
    RETAINED_DRAFT,
    STALE_BASE,
    STALE_EXTERNAL,
    STALE_PATH,
    STORAGE_FULL_CASE,
    STORAGE_RETRY_DRAFT,
    damage_transcript,
    fill_fixture_session,
    mount_fixture_session,
    saved_transcript,
    snapshot,
    transcript_artifacts,
    transcript_disk_state,
    transcript_summary,
    validate_stale_input,
    validate_stale_proposal,
    validate_storage_full,
    validate_transcript_fault,
    workspace_snapshots,
)
from installed_model_faults import (
    crash_engine,
    crash_runtime,
    identify_engine,
    identify_process,
    run_snapshot,
    validate_model_crash,
)
from installed_runtime_faults import (
    EFFECT_BEFORE,
    EFFECT_PATH,
    command_input,
    effect_snapshot,
    validate_runtime_effect,
)
from performance_evidence import (
    LinuxSampler,
    bounded_read,
    inference_for_run,
    process_identity,
    validate_performance,
)
from release_manifest import digest, regular_file
from software_fixtures import (
    IDS,
    SOFTWARE_CASES,
    definition_hash,
    installed_bundle_root,
    prepare_source_repository,
    snapshots,
    spec_for,
    validate_effects,
    validate_installed_bundle,
    validate_run,
    validate_test_input,
    verify_repository,
)

ELEMENT = "element-6066-11e4-a52e-4f735466cecf"
MAX_RESPONSE = 8 * 1024 * 1024
ASSISTANT = '[aria-label="Agent transcript"] [class~="pl-[35px]"] > div:last-of-type'
CANONICAL_PARTS = """
const canonical=v=>Array.isArray(v)?v.map(canonical):v!==null&&typeof v==='object'
  ?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)])):v;
return arguments[0].map(v=>JSON.stringify(canonical(v)));
"""


class DriverError(RuntimeError):
    pass


class Blocked(RuntimeError):
    pass


class WebDriver:
    def __init__(self, port: int, deadline: float) -> None:
        if type(port) is not int or not 0 < port < 65536:
            raise ValueError("WebDriver must use a valid loopback port")
        self.port = port
        self.deadline = deadline
        self.session: str | None = None
        self.roundtrips: list[float] = []
        self.on_poll: Callable[[], None] | None = None

    def request(self, method: str, path: str, data: Any = None) -> Any:
        if method not in {"GET", "POST", "DELETE"} or not re.fullmatch(r"/[A-Za-z0-9_./%-]*", path):
            raise ValueError("Invalid WebDriver command path")
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise DriverError("Installed fixture exceeded its total deadline")
        body = None if data is None else json.dumps(data, allow_nan=False).encode()
        if body is not None and len(body) > 262144:
            raise DriverError("WebDriver request exceeded its byte budget")
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=min(10, remaining))
        started = time.monotonic()
        try:
            connection.request(
                method, path, body=body, headers={"Content-Type": "application/json"}
            )
            response = connection.getresponse()
            payload = response.read(MAX_RESPONSE + 1)
            if len(payload) > MAX_RESPONSE:
                raise DriverError("WebDriver response exceeded its byte budget")
            if response.status not in {200, 201}:
                raise DriverError(f"WebDriver rejected {path} (HTTP {response.status})")
            protocol = json.loads(payload)
            if not isinstance(protocol, dict) or "value" not in protocol:
                raise DriverError("WebDriver returned an invalid protocol response")
            value = protocol["value"]
            if isinstance(value, dict) and value.get("error"):
                raise DriverError(
                    f"WebDriver {value['error']}: {str(value.get('message', ''))[:1000]}"
                )
            return value
        finally:
            self.roundtrips.append((time.monotonic() - started) * 1000)
            connection.close()

    def command(self, method: str, path: str, data: Any = None) -> Any:
        if self.session is None:
            raise DriverError("No installed WebKit automation session")
        return self.request(method, f"/session/{quote(self.session, safe='')}{path}", data)

    def start(self, binary: Path) -> dict[str, Any]:
        response = self.request(
            "POST",
            "/session",
            {
                "capabilities": {
                    "alwaysMatch": {
                        "browserName": "MiniBrowser",
                        "webkitgtk:browserOptions": {"binary": str(binary), "args": []},
                    }
                }
            },
        )
        if not isinstance(response, dict) or not isinstance(response.get("sessionId"), str):
            raise DriverError("WebKitGTK did not create the installed app session")
        self.session = response["sessionId"]
        self.command("POST", "/timeouts", {"implicit": 0, "pageLoad": 30000, "script": 5000})
        capabilities = response.get("capabilities")
        if not isinstance(capabilities, dict) or not capabilities:
            raise DriverError("Real installed WebKit session capabilities are absent")
        return capabilities

    def script(self, script: str, arguments: list[Any] | None = None) -> Any:
        return self.command("POST", "/execute/sync", {"script": script, "args": arguments or []})

    def inference(self, run_id: str) -> Any:
        # Use the same private native endpoint as the app. The bearer stays in the
        # WebView and is never returned through WebDriver or written to evidence.
        result = self.command(
            "POST",
            "/execute/async",
            {
                "script": """
const runId=arguments[0], done=arguments[arguments.length-1];
(async()=>{
  let timer, reader;
  try {
    const invoke=window.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke!=='function') throw new Error('native endpoint unavailable');
    const endpoint=await invoke('agent_runtime_endpoint');
    if (endpoint?.status!=='running' || !Number.isInteger(endpoint.port) ||
        endpoint.port<1 || endpoint.port>65535 || typeof endpoint.token!=='string' ||
        !endpoint.token || endpoint.token.length>256) throw new Error('runtime unavailable');
    const abort=new AbortController();
    timer=setTimeout(()=>abort.abort(),4000);
    const response=await fetch('http://127.0.0.1:'+endpoint.port+'/v1/runs/'+encodeURIComponent(runId)+'/inference',
      {headers:{Authorization:'Bearer '+endpoint.token},signal:abort.signal,redirect:'error'});
    if (response.status!==200 || !response.body) throw new Error('inference unavailable');
    reader=response.body.getReader();
    const chunks=[]; let count=0;
    while (true) {
      const chunk=await reader.read();
      if (chunk.done) break;
      count+=chunk.value.byteLength;
      if (count>8388608) throw new Error('inference response exceeded bound');
      chunks.push(chunk.value);
    }
    const bytes=new Uint8Array(count); let offset=0;
    for (const chunk of chunks) {bytes.set(chunk,offset); offset+=chunk.byteLength;}
    done({ok:true,value:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))});
  } catch {
    if (reader) try {await reader.cancel();} catch {}
    done({ok:false});
  } finally {if(timer) clearTimeout(timer);}
})();
""",
                "args": [run_id],
            },
        )
        if (
            not isinstance(result, dict)
            or result.get("ok") is not True
            or set(result) != {"ok", "value"}
        ):
            raise DriverError("Authenticated canonical inference receipt could not be read")
        return result["value"]

    def runtime_status(self) -> dict[str, Any]:
        result = self.command(
            "POST",
            "/execute/async",
            {
                "script": "const done=arguments[arguments.length-1]; window.__TAURI_INTERNALS__.invoke('agent_runtime_status').then(value=>done({ok:true,value})).catch(()=>done({ok:false}));",
                "args": [],
            },
        )
        if (
            not isinstance(result, dict)
            or result.get("ok") is not True
            or not isinstance(result.get("value"), dict)
        ):
            raise DriverError("Native runtime supervisor status is unavailable")
        value = result["value"]
        if not isinstance(value, dict):
            raise DriverError("Native runtime status is not an object")
        return value

    def find(self, xpath: str, enabled: bool = False) -> dict[str, str] | None:
        values = self.command("POST", "/elements", {"using": "xpath", "value": xpath})
        if not isinstance(values, list):
            raise DriverError("WebDriver returned invalid element results")
        visible = []
        for value in values:
            if not isinstance(value, dict) or not isinstance(value.get(ELEMENT), str):
                raise DriverError("WebDriver returned an invalid element identity")
            if self.script(
                "const e=arguments[0]; return !!(e.getClientRects().length && "
                "getComputedStyle(e).visibility!=='hidden' && "
                "(!arguments[1] || (!e.disabled && e.getAttribute('aria-disabled')!=='true')));",
                [value, enabled],
            ):
                visible.append(value)
        if len(visible) > 1:
            raise DriverError(f"Ambiguous installed UI selector: {xpath[:200]}")
        return visible[0] if visible else None

    def transcript(self, session_id: str) -> Any:
        """Read the real installed workspace-service snapshot; never seed records."""
        result = self.command(
            "POST",
            "/execute/async",
            {
                "script": """
const sessionId=arguments[0], done=arguments[arguments.length-1];
(async()=>{
  let timer, reader;
  try {
    const invoke=window.__TAURI_INTERNALS__?.invoke;
    if(typeof invoke!=='function') throw new Error('native endpoint unavailable');
    const port=await invoke('agent_port');
    if(!Number.isInteger(port)||port<1||port>65535) throw new Error('workspace unavailable');
    const abort=new AbortController(); timer=setTimeout(()=>abort.abort(),4000);
    const response=await fetch('http://127.0.0.1:'+port+'/v1/sessions/'+encodeURIComponent(sessionId)+'/transcript',
      {signal:abort.signal,redirect:'error'});
    if(response.status!==200||!response.body) throw new Error('snapshot unavailable');
    reader=response.body.getReader(); const chunks=[]; let count=0;
    while(true){const chunk=await reader.read();if(chunk.done)break;
      count+=chunk.value.byteLength;if(count>8388608)throw new Error('snapshot exceeded bound');chunks.push(chunk.value);}
    const bytes=new Uint8Array(count); let offset=0;
    for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
    done({ok:true,value:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))});
  } catch {
    if(reader)try{await reader.cancel();}catch{}
    done({ok:false});
  } finally {if(timer)clearTimeout(timer);}
})();
""",
                "args": [session_id],
            },
        )
        if (
            not isinstance(result, dict)
            or set(result) != {"ok", "value"}
            or result["ok"] is not True
        ):
            raise DriverError("Installed transcript snapshot could not be read")
        return result["value"]

    def wait(self, predicate: Callable[[], Any], seconds: float, label: str) -> Any:
        deadline = min(self.deadline, time.monotonic() + seconds)
        while time.monotonic() < deadline:
            if self.on_poll is not None:
                self.on_poll()
            value = predicate()
            if value:
                return value
            time.sleep(min(0.1, max(0, deadline - time.monotonic())))
        raise DriverError(f"Timed out observing installed UI: {label}")

    def click(self, xpath: str, seconds: float = 15) -> None:
        element = self.wait(lambda: self.find(xpath, enabled=True), seconds, xpath)
        self.command("POST", f"/element/{quote(element[ELEMENT], safe='')}/click", {})

    def fill(self, xpath: str, text: str) -> None:
        element = self.wait(lambda: self.find(xpath, enabled=True), 15, xpath)
        path = f"/element/{quote(element[ELEMENT], safe='')}"
        self.command("POST", path + "/clear", {})
        self.command("POST", path + "/value", {"text": text})

    def keys(self, xpath: str, text: str) -> None:
        element = self.wait(lambda: self.find(xpath, enabled=True), 15, xpath)
        self.command("POST", f"/element/{quote(element[ELEMENT], safe='')}/value", {"text": text})

    def text(self, css: str = "body") -> str:
        value = self.script(
            "return Array.from(document.querySelectorAll(arguments[0])).map(e=>e.innerText).join('\\n');",
            [css],
        )
        if not isinstance(value, str) or len(value.encode()) > 1024 * 1024:
            raise DriverError("Installed UI text is invalid or exceeds its budget")
        return value

    def contains(self, text: str, css: str = "body", seconds: float = 15) -> None:
        self.wait(lambda: text in self.text(css), seconds, text)

    def expand(self, xpath: str) -> None:
        selector = f"({xpath}//details[not(@open)]/summary)[1]"
        for _ in range(100):
            if self.find(selector) is None:
                return
            self.click(selector)
        raise DriverError("Installed receipt expansion exceeded its item budget")

    def screenshot(self) -> bytes:
        encoded = self.command("GET", "/screenshot")
        if not isinstance(encoded, str):
            raise DriverError("Installed screenshot is missing")
        data = base64.b64decode(encoded, validate=True)
        if not data.startswith(b"\x89PNG\r\n\x1a\n") or len(data) > 6 * 1024 * 1024:
            raise DriverError("Installed screenshot is not a bounded PNG")
        return data

    def close(self) -> None:
        if self.session is not None:
            try:
                self.command("DELETE", "")
            finally:
                self.session = None


def literal(value: str) -> str:
    # XPath 1.0 has no backslash escaping; concat preserves strings containing both quotes.
    if "'" not in value:
        return "'" + value + "'"
    if '"' not in value:
        return '"' + value + '"'
    return "concat(" + ',"\'",'.join("'" + part + "'" for part in value.split("'")) + ")"


def button(text: str) -> str:
    return f"//button[normalize-space(.)={literal(text)} or @aria-label={literal(text)}]"


def labelled(text: str, tag: str = "textarea") -> str:
    return f"//{tag}[@aria-label={literal(text)}]"


class Desktop:
    def __init__(
        self,
        fixture: dict[str, Any],
        bin_dir: Path,
        root: Path,
        deadline: float,
        offline: bool = True,
        *,
        state_paths: tuple[Path, Path] | None = None,
    ) -> None:
        self.fixture = fixture
        self.bin_dir = bin_dir
        self.root = root
        self.home, self.workspace = state_paths or (root / "home", root / "workspace")
        self.env = isolated_environment(self.home, self.workspace)
        self.env.update(
            {"TAURI_WEBVIEW_AUTOMATION": "true", "ZOC_OFFLINE": "1" if offline else "0"}
        )
        self.processes: list[subprocess.Popen[bytes]] = []
        self.deadline = deadline
        self.ui: WebDriver | None = None
        self.capabilities: dict[str, Any] = {}
        self.peak_rss_kib = 0
        self.last_rss_at = 0.0
        self.performance_sampler: LinuxSampler | None = None

    def start(self) -> WebDriver:
        xvfb = subprocess.Popen(
            [
                self.fixture["tools"]["Xvfb"]["path"],
                "-displayfd",
                "1",
                "-screen",
                "0",
                "1440x1000x24",
                "-nolisten",
                "tcp",
            ],
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.processes.append(xvfb)
        # Xvfb's display number is zero-based, unlike TCP ports.
        assert xvfb.stdout is not None
        with selectors.DefaultSelector() as selector:
            selector.register(xvfb.stdout, selectors.EVENT_READ)
            if not selector.select(min(10, max(0.001, self.deadline - time.monotonic()))):
                raise Blocked("Private Xvfb display did not become available")
            raw = os.read(xvfb.stdout.fileno(), 64).strip()
        if not raw.isdigit() or int(raw) > 65535:
            raise Blocked("Xvfb announced an invalid private display")
        self.env["DISPLAY"] = ":" + raw.decode()
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        driver = subprocess.Popen(
            [
                self.fixture["tools"]["WebKitWebDriver"]["path"],
                "--host=127.0.0.1",
                f"--port={port}",
            ],
            env=self.env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.processes.append(driver)
        ui = WebDriver(port, self.deadline)
        ui.on_poll = self.sample_rss
        self.ui = ui

        def ready() -> bool:
            if driver.poll() is not None:
                raise Blocked("Pinned WebKitWebDriver exited before its protocol became available")
            try:
                return isinstance(ui.request("GET", "/status"), dict)
            except (OSError, DriverError, ValueError):
                return False

        self.ui.wait(ready, self.fixture["budgets"]["startupSeconds"], "WebKit driver readiness")
        try:
            self.capabilities = self.ui.start(self.bin_dir / "zoc-studio")
        except (OSError, DriverError, ValueError) as error:
            raise Blocked(
                f"Installed WebKitGTK automation handshake is unqualified: {error}"
            ) from error
        return self.ui

    def sample_rss(self) -> None:
        if self.performance_sampler is not None:
            self.performance_sampler.sample()
        if time.monotonic() - self.last_rss_at < 0.5:
            return
        self.last_rss_at = time.monotonic()
        total = 0
        pids = set()
        for process in self.processes:
            pids.add(process.pid)
            pids.update(descendants(process.pid))
        for pid in pids:
            try:
                line = next(
                    line
                    for line in Path(f"/proc/{pid}/status").read_text().splitlines()
                    if line.startswith("VmRSS:")
                )
                total += int(line.split()[1])
            except (OSError, ValueError, StopIteration):
                pass
        # Includes WebKit, driver, Xvfb and all app sidecars; reported as sampled, not exact peak.
        self.peak_rss_kib = max(self.peak_rss_kib, total)

    def native_path(self, title: str, path: Path) -> None:
        executable = self.fixture["tools"]["xdotool"]["path"]

        def window() -> str | None:
            result = subprocess.run(
                [executable, "search", "--onlyvisible", "--name", "^" + re.escape(title) + "$"],
                env=self.env,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
            if len(result.stdout) > 4096:
                raise DriverError("Native dialog search exceeded its output budget")
            values = result.stdout.decode().split()
            if len(values) > 1:
                raise DriverError("Native fixture dialog is ambiguous")
            return values[0] if values and values[0].isdigit() else None

        assert self.ui is not None
        identity = self.ui.wait(window, 15, title)
        for arguments in (
            ["windowfocus", "--sync", identity],
            ["key", "--window", identity, "ctrl+l"],
            ["type", "--window", identity, "--clearmodifiers", "--delay", "1", str(path)],
            ["key", "--window", identity, "Return"],
        ):
            subprocess.run(
                [executable, *arguments],
                env=self.env,
                check=True,
                timeout=10,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        # GTK may navigate to the folder first, requiring its affirmative action afterwards.
        if path.is_dir():
            time.sleep(0.2)
            if window() == identity:
                subprocess.run(
                    [executable, "key", "--window", identity, "alt+o"],
                    env=self.env,
                    check=True,
                    timeout=5,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )

    def runtime(self) -> dict[str, Any]:
        value = bounded_json(self.home / ".zoc-studio/llamacpp-runtime.json")
        if not isinstance(value, dict):
            raise DriverError("Native model status is not an object")
        if value.get("state") != "ready" or value.get("running") is not True:
            raise DriverError("Native model is not actually ready")
        if value.get("loaded_model_path") != self.fixture["model"]["path"]:
            raise DriverError("Native resident model differs from the supplied fixture")
        binary = value.get("binary_path")
        if not isinstance(binary, str) or digest(Path(binary)) != digest(
            self.bin_dir / "llama-server"
        ):
            raise DriverError("Resident inference engine differs from installed release provenance")
        return value

    def probe(self, command: list[str], expected: int = 0, maximum: int = 65536) -> str:
        process = subprocess.Popen(
            command,
            cwd=self.workspace,
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        deadline = min(self.deadline, time.monotonic() + 10)
        result = bytearray()
        try:
            assert process.stdout is not None
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise DriverError("Pinned fixture evidence command timed out")
                    data = os.read(process.stdout.fileno(), 4096)
                    if not data:
                        break
                    result.extend(data)
                    if len(result) > maximum:
                        raise DriverError(
                            "Pinned fixture evidence command exceeded its byte budget"
                        )
            if process.wait(timeout=max(0.001, deadline - time.monotonic())) != expected:
                raise DriverError("Pinned fixture evidence command returned an unexpected exit")
            return result.decode("utf-8", errors="replace")
        finally:
            stop_process(process)

    def git(self, arguments: list[str], expected: int = 0) -> str:
        return self.probe(
            [self.fixture["tools"]["git"]["path"], "-c", "core.fsmonitor=false", *arguments],
            expected,
        )

    def close(self) -> None:
        tracked = {}
        for process in self.processes:
            if process.poll() is None:
                tracked.update(descendants(process.pid))
        errors: list[Exception] = []
        if self.ui is not None:
            try:
                self.ui.close()
            except (OSError, DriverError, ValueError) as error:
                errors.append(error)
        for process in reversed(self.processes):
            try:
                stop_process(process)
            except (OSError, subprocess.TimeoutExpired) as error:
                errors.append(error)
        signal_descendants(tracked, signal.SIGKILL)
        self.processes.clear()
        if errors:
            raise DriverError(
                f"Installed fixture teardown failed for {len(errors)} operation(s)"
            ) from errors[0]


def vulkan_load_receipt(
    path: Path, model: dict[str, Any], telemetry: dict[str, Any], engine: dict[str, Any]
) -> dict[str, Any]:
    """Keep only the layer, buffer and PCI-device lines for the current native engine launch."""
    log = bounded_read(path, 11 * 1024 * 1024).decode(errors="replace")
    launches = re.split(r"^\S+ spawn: ", log, flags=re.MULTILINE)
    command, _, tail = launches[-1].partition("\n")
    if (
        len(launches) < 2
        or not command.startswith('"' + model["binary_path"] + '" (')
        or f" -m {model['loaded_model_path']} --alias {model['loaded_model_id']} -ngl "
        not in command
        or f" --port {model['port']} " not in command + " "
    ):
        raise ValueError("The engine log does not contain the current native model launch")
    devices = re.findall(
        r"^\S+ stderr: [^:\n]*\bllama_prepare_model_devices:\s+(using device Vulkan\d+ [^\n]{1,400})$",
        tail,
        re.MULTILINE,
    )
    buffers = re.findall(
        r"^\S+ stderr: [^:\n]*\bload_tensors:\s+(Vulkan\d+ model buffer size =\s*\d+\.\d+ MiB)$",
        tail,
        re.MULTILINE,
    )
    layers = re.findall(
        r"^\S+ stderr: [^:\n]*\bload_tensors:\s+(offloaded \d+/\d+ layers to GPU)$",
        tail,
        re.MULTILINE,
    )
    if layers:
        buffers_by_device = {buffer.split(" ", 1)[0]: buffer for buffer in buffers}
        for device in devices:
            buffer = buffers_by_device.get(device.split(" ", 3)[2])
            if buffer is None:
                continue
            receipt = {
                "device": device,
                "buffer": buffer,
                "layers": layers[-1],
                "port": model["port"],
                "modelId": model["loaded_model_id"],
                "engineProcess": {key: engine[key] for key in ("pid", "startTicks", "path")},
            }
            try:
                validate_vulkan_load(receipt, model, telemetry)
            except ValueError:
                continue
            return receipt
    raise ValueError(
        "Current engine launch did not report positive layer offload and weights on a measured AMD Vulkan device"
    )


class Suite:
    def __init__(
        self, fixture: dict[str, Any], report: dict[str, Any], desktop: Desktop, output: Path
    ) -> None:
        self.fixture, self.report, self.desktop, self.output = fixture, report, desktop, output
        if desktop.ui is None:
            raise DriverError("Suite requires a real installed desktop session")
        self.ui: WebDriver = desktop.ui
        self.current: dict[str, Any] | None = None
        self.terminal_buffer = ""
        self.conflict_inspection = ""
        self.software_observation: dict[str, Any] | None = None
        self.stale_observation: dict[str, Any] | None = None
        self.transcript_observation: dict[str, Any] | None = None
        self.storage_observation: dict[str, Any] | None = None
        self.performance_observation: dict[str, Any] | None = None
        self.vulkan_load: dict[str, Any] | None = None
        self.model_crash_observation: dict[str, Any] | None = None
        self.runtime_effect_observation: dict[str, Any] | None = None
        self.continuation_observation: dict[str, Any] | None = None
        self.budget_observation: dict[str, Any] | None = None
        self.evidence = output.parent / "desktop-evidence"
        self.evidence.mkdir(exist_ok=True)

    def assert_true(self, observed: bool, description: str) -> None:
        assert self.current is not None
        self.current["assertions"].append(
            {"description": description, "observed": observed is True}
        )
        if observed is not True:
            raise DriverError(description)

    def capture(self, name: str) -> list[dict[str, Any]]:
        assert self.ui is not None
        self.desktop.sample_rss()
        if name == "runtime-effect-recovery" and self.runtime_effect_observation is not None:
            scope = self.runtime_effect_observation["scope"]
            self.runtime_effect_observation["restored"] = effect_snapshot(
                self.ui.transcript(scope["sessionId"]),
                scope,
                self.fixture["tools"]["python"]["path"],
            )
            self.runtime_effect_observation["restoredUi"] = self.interrupted_effect_ui(
                scope, self.runtime_effect_observation["before"]["commandPart"]
            )
            self.runtime_effect_observation["filesAfterFreshRun"] = workspace_snapshots(
                self.desktop.root / "workspace", FIXTURE_FILES
            )
            self.runtime_effect_observation["crashReport"] = self.native_runtime_crash(
                self.runtime_effect_observation["statusReconnected"]
            )
            validate_runtime_effect(
                self.runtime_effect_observation,
                self.report,
                self.runtime_effect_observation["filesAfterFreshRun"],
            )
        if name == "model-crash" and self.model_crash_observation is not None:
            scope = self.model_crash_observation["scope"]
            self.model_crash_observation["restored"] = run_snapshot(
                self.ui.transcript(scope["sessionId"]), scope["runId"]
            )
            self.model_crash_observation["restoredFailureUi"] = self.restored_failure_ui(scope)
            validate_model_crash(self.model_crash_observation, self.report)
        if self.transcript_observation is not None:
            self.transcript_observation.update(
                transcript_artifacts(
                    self.desktop.root / "home", self.transcript_observation["sessionId"]
                )
            )
            if name in {"transcript-backup-recovery", "transcript-unreadable"}:
                validate_transcript_fault(name, self.transcript_observation)
        state: dict[str, Any] = {
            "bodyText": self.ui.text(),
            "assistantText": self.ui.text(ASSISTANT),
            "taskText": self.ui.text("section[aria-label='Autonomous tasks'] article"),
            "sourceText": self.ui.text('[aria-label="Sources"]'),
            "sourceLinks": self.ui.script(
                "return Array.from(document.querySelectorAll('[aria-label=\"Sources\"] a')).map(a=>a.href);"
            ),
            "driverCapabilities": self.desktop.capabilities,
            "sampledProcessTreeRssKiB": self.desktop.peak_rss_kib,
            "files": {},
            "editorText": self.ui.text(".monaco-editor .view-lines").replace("\u00a0", " "),
            "terminalBuffer": self.terminal_buffer,
            "conflictInspectionText": self.conflict_inspection,
            "softwareWorkflow": self.software_observation,
            "staleProposal": self.stale_observation,
            "transcriptFault": self.transcript_observation,
            "transcriptStorage": self.storage_observation if name == STORAGE_FULL_CASE else None,
            "performance": self.performance_observation,
            "modelCrash": self.model_crash_observation,
            "runtimeEffect": self.runtime_effect_observation,
            "taskBudget": self.budget_observation if name == task_budget.CASE else None,
            "taskContinuation": self.continuation_observation
            if name == continuation.CASE
            else None,
            "gitBranch": self.desktop.git(["symbolic-ref", "--short", "HEAD"]).strip(),
            "gitRefs": self.desktop.git(["show-ref"]),
            "gitUnmerged": self.desktop.git(["ls-files", "-u"]),
            "mergeInProgress": (self.desktop.root / "workspace/.git/MERGE_HEAD").exists(),
        }
        state["files"] = workspace_snapshots(self.desktop.root / "workspace", FIXTURE_FILES)
        if name == task_budget.CASE and self.budget_observation is not None:
            task_budget.validate(self.budget_observation, self.report, state["files"])
        if name == continuation.CASE and self.continuation_observation is not None:
            continuation.validate_continuation(
                self.continuation_observation, self.report, state["files"]
            )
        if name == "amd-vulkan":
            state["vulkanLoad"] = self.vulkan_load
        with contextlib.suppress(OSError, DriverError, ValueError):
            state["residentModel"] = self.desktop.runtime()
            state["modelBinarySha256"] = digest(Path(state["residentModel"]["binary_path"]))
        paths = [self.evidence / f"{name}.png", self.evidence / f"{name}.json"]
        paths[0].write_bytes(self.ui.screenshot())
        write_report(paths[1], state)
        return [
            {
                "path": str(path.relative_to(self.output.parent)),
                "sha256": digest(path),
                "bytes": path.stat().st_size,
            }
            for path in paths
        ]

    def case(self, name: str, work: Callable[[], None]) -> bool:
        self.current = next(case for case in self.report["cases"] if case["id"] == name)
        started = time.monotonic()
        prior_deadline = self.desktop.deadline
        assert self.ui is not None
        self.desktop.deadline = min(
            prior_deadline, started + self.fixture["budgets"]["caseSeconds"]
        )
        self.ui.deadline = self.desktop.deadline
        self.current["assertions"] = []
        try:
            work()
            self.current["evidence"] = self.capture(name)
            if not self.current["assertions"]:
                raise DriverError("Workflow produced no observed assertions")
            self.current.update({"status": "passed", "reason": "Observed in the installed desktop"})
        except (OSError, ValueError, DriverError, Blocked, subprocess.SubprocessError) as error:
            self.current.update(
                {
                    "status": "blocked" if isinstance(error, Blocked) else "failed",
                    "reason": str(error)[:2000],
                }
            )
            with contextlib.suppress(OSError, ValueError, DriverError):
                self.current["evidence"] = self.capture(name)
        finally:
            self.current["elapsedMs"] = round((time.monotonic() - started) * 1000, 3)
            self.ui.deadline = prior_deadline
            self.desktop.deadline = prior_deadline
            self.report["metrics"]["sampledPeakRssMiB"] = round(self.desktop.peak_rss_kib / 1024, 3)
            write_report(self.output, self.report)
        return bool(self.current["status"] == "passed")

    def new_chat(self, mode: str = "Ask", isolated: bool | None = None) -> None:
        assert self.ui is not None
        self.ui.click(button("New session"))
        self.ui.wait(
            lambda: self.ui.find(labelled("Describe what you want to build")),
            20,
            "new chat composer",
        )
        self.ui.click(
            "//button[@aria-haspopup and (normalize-space(.)='Ask' or normalize-space(.)='Plan' or normalize-space(.)='Agent')]"
        )
        self.ui.click(f"//*[@aria-label='Mode']//button[normalize-space(.)={literal(mode)}]")
        if isolated is not None:
            control = "//label[normalize-space(.)='New worktree']//input[@type='checkbox']"
            selected = self.ui.script("return arguments[0].checked;", [self.ui.find(control)])
            if type(selected) is not bool:
                raise DriverError("Mounted worktree control did not expose its selection")
            if selected != isolated:
                self.ui.click(control)
            self.assert_true(
                self.ui.script("return arguments[0].checked;", [self.ui.find(control)]) is isolated,
                "Mounted worktree control matches the intended supervised workspace scope",
            )

    def prompt(self, text: str) -> float:
        assert self.ui is not None
        self.ui.fill(
            "//textarea[@aria-label='Describe what you want to build' or "
            "@aria-label='Ask a follow-up, or start a new task']",
            text,
        )
        started = time.monotonic()
        self.ui.click(button("Send"))
        return started

    def finished(self) -> None:
        assert self.ui is not None
        self.ui.wait(
            lambda: self.ui.find(labelled("Ask a follow-up, or start a new task")),
            self.fixture["budgets"]["completionSeconds"],
            "finished agent run",
        )

    def file_equals(self, path: str, expected: str) -> None:
        file = self.desktop.root / "workspace" / path
        regular_file(file)
        self.assert_true(
            file.read_text() == expected, f"Actual on-disk {path} equals expected bytes"
        )

    def onboarding(self) -> None:
        assert self.ui is not None
        self.ui.click(button("Get Started"))
        self.ui.contains("We found your hardware", seconds=30)
        runtime = "CPU only" if self.fixture["expectedBackend"] == "cpu" else "Vulkan"
        self.ui.click(f"//*[@role='radio'][contains(normalize-space(.),{literal(runtime)})]")
        self.ui.click(button("Continue"))
        self.ui.click(button("I already have a model on this machine"))
        self.desktop.native_path(
            "Choose a llama.cpp .gguf model", Path(self.fixture["model"]["path"])
        )
        model_name = re.sub(
            r"\.gguf$", "", Path(self.fixture["model"]["path"]).name, flags=re.IGNORECASE
        )
        self.ui.click(button("Use " + model_name), 30)
        self.ui.contains("Tune your local model")
        if self.fixture["expectedBackend"] == "vulkan":
            self.ui.keys(labelled("GPU offload", "input"), "\ue011\ue014")
        self.ui.click(button("Continue"))
        self.ui.click(button("Browse…"))
        self.desktop.native_path("Choose your workspace folder", self.desktop.root / "workspace")
        self.ui.contains(str(self.desktop.root / "workspace"))
        self.ui.click(button("Continue"))
        self.ui.click("//*[@role='radio'][contains(normalize-space(.),'Ask every time')]")
        self.ui.click(button("Continue"))
        self.ui.click(button("Start coding"))
        self.ui.wait(
            lambda: self.ui.find(button("New session")),
            self.fixture["budgets"]["startupSeconds"],
            "verified setup persisted",
        )
        status = self.desktop.runtime()
        self.assert_true(
            bool(status.get("loaded_model_id")), "Real native loaded model identity is published"
        )
        self.assert_true(
            status["loaded_model_path"] == self.fixture["model"]["path"],
            "Onboarding loaded supplied model",
        )
        self.report["residentModel"] = status
        if self.fixture["expectedBackend"] == "cpu":
            self.assert_true(
                type(status.get("n_gpu_layers")) is int and status["n_gpu_layers"] == 0,
                "Installed CPU engine loaded the model with zero GPU layers",
            )

    def offline_chat(self) -> None:
        assert self.ui is not None
        self.new_chat()
        started = self.prompt("Compute 173 plus 219. Print only the decimal result.")
        self.ui.contains("392", ASSISTANT, self.fixture["budgets"]["answerSeconds"])
        self.report["metrics"]["answerMs"] = (time.monotonic() - started) * 1000
        self.finished()
        self.report["metrics"]["completionMs"] = (time.monotonic() - started) * 1000
        self.assert_true(
            "392" in self.ui.text(ASSISTANT), "Generated correct answer absent from the user prompt"
        )
        self.assert_true(
            self.desktop.runtime()["running"] is True, "Supplied local engine remained resident"
        )

    def inference_scope(self, expected_run: str | None = None) -> dict[str, str]:
        scope = self.ui.wait(
            lambda: self.ui.script(
                "const e=document.querySelector('[aria-label=\"Agent transcript\"]');return e?.dataset.runId&&e.dataset.sessionId&&(!arguments[0]||e.dataset.runId===arguments[0])?{runId:e.dataset.runId,sessionId:e.dataset.sessionId}:null;",
                [expected_run],
            ),
            15,
            "mounted run and session identities",
        )
        if (
            not isinstance(scope, dict)
            or set(scope) != {"runId", "sessionId"}
            or any(not isinstance(item, str) or not item for item in scope.values())
        ):
            raise DriverError("Mounted chat did not expose its actual run scope")
        return {**scope, "workspaceRoot": str(self.desktop.root / "workspace")}

    def process_roots(self) -> dict[int, int]:
        return {
            process.pid: process_identity(Path("/proc"), process.pid)[1]
            for process in self.desktop.processes
            if process.poll() is None
        }

    def restored_failure_ui(self, scope: dict[str, str]) -> dict[str, Any]:
        log = (
            "//*[@aria-label='Agent transcript' and @data-run-id="
            + literal(scope["runId"])
            + " and @data-session-id="
            + literal(scope["sessionId"])
            + "]"
        )
        self.ui.wait(
            lambda: self.ui.find(log + "[@data-recorded-run-state='failed']"),
            15,
            "restored failed run lifecycle",
        )
        self.ui.wait(
            lambda: self.ui.find("//*[@role='alert' and @aria-label='Run failure']"),
            15,
            "restored visible run failure",
        )
        observed = self.ui.script(
            "const e=document.querySelector('[aria-label=\"Agent transcript\"]');return {runId:e.dataset.runId,sessionId:e.dataset.sessionId,recordedState:e.dataset.recordedRunState,text:Array.from(e.querySelectorAll('[aria-label=\"Run failure\"]')).map(e=>e.innerText).join('\\n')};"
        )
        if not isinstance(observed, dict):
            raise DriverError("Mounted restored run did not expose its failure state")
        return observed

    def model_crash(self) -> None:
        """Future installed-only fault: no execution in source or contract tests."""
        if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
            raise Blocked("Installed model-crash qualification requires Linux pidfd support")
        self.new_chat()
        native = self.desktop.runtime()
        model_id, model_path = native["loaded_model_id"], native["loaded_model_path"]
        roots = self.process_roots()
        hashes = {item["name"]: item["sha256"] for item in self.report["release"]["executables"]}
        engine = identify_engine(
            roots, Path(native["binary_path"]), hashes["llama-server"], model_path, model_id
        )
        runtime = identify_process(
            roots,
            self.desktop.bin_dir / "zoc-studio-agent-runtime",
            hashes["zoc-studio-agent-runtime"],
        )
        self.prompt(
            "Print the integers from 1 through 100000, one per line. Start immediately. Do not use tools."
        )
        scope = self.inference_scope()

        def partial() -> dict[str, Any] | None:
            try:
                saved = run_snapshot(self.ui.transcript(scope["sessionId"]), scope["runId"])
            except ValueError:
                return None
            return saved if saved["receipts"] == [] and len(saved["text"]) >= 6 else None

        before = self.ui.wait(
            partial,
            self.fixture["budgets"]["answerSeconds"],
            "actual durable partial generation checkpoint",
        )
        running = self.ui.inference(scope["runId"])
        if (
            not isinstance(running, dict)
            or running.get("state") != "running"
            or running.get("inferenceReceipts") != []
        ):
            raise Blocked(
                "Model fault requires a still-running provider request; no idle engine was signalled"
            )
        injected = crash_engine(roots, engine, model_path, model_id)
        status_path = self.desktop.root / "home/.zoc-studio/llamacpp-runtime.json"
        failure = self.ui.wait(
            lambda: (
                value
                if isinstance(value := bounded_json(status_path), dict)
                and value.get("state") == "error"
                else None
            ),
            15,
            "native supervisor publishes model crash",
        )
        control = (
            "//*[@aria-label='Local model status' and @data-model-id=" + literal(model_id) + "]"
        )
        self.ui.wait(
            lambda: self.ui.find(control + "[@data-model-state='error']"),
            15,
            "mounted native model failure",
        )
        failure_ui = self.ui.script(
            "const e=arguments[0],b=Array.from(e.querySelectorAll('button')).find(b=>b.innerText.startsWith('Load '));return {state:e.dataset.modelState,modelId:e.dataset.modelId,endpoint:e.dataset.modelEndpoint,text:e.innerText,reloadEnabled:!!b&&!b.disabled};",
            [self.ui.find(control)],
        )
        self.ui.wait(
            lambda: self.ui.find("//*[@role='alert' and @aria-label='Run failure']"),
            15,
            "mounted failed run",
        )
        failed_inference = self.ui.wait(
            lambda: (
                value
                if isinstance(value := self.ui.inference(scope["runId"]), dict)
                and value.get("state") == "failed"
                and len(value.get("inferenceReceipts", [])) == 1
                else None
            ),
            15,
            "canonical failed inference receipt",
        )

        def failed_saved() -> dict[str, Any] | None:
            saved = run_snapshot(self.ui.transcript(scope["sessionId"]), scope["runId"])
            return (
                saved
                if saved["receipts"] == failed_inference["inferenceReceipts"]
                and any(entry.get("type") == "run.finished" for entry in saved["journal"])
                else None
            )

        failed = self.ui.wait(
            failed_saved, 15, "failed response and receipt persist before restart"
        )
        self.desktop.close()
        self.ui = self.desktop.start()
        self.ui.wait(
            lambda: self.ui.find(button("New session")),
            30,
            "completed setup after model-crash restart",
        )
        self.select_session(scope["sessionId"])
        self.ui.contains(before["text"].strip(), ASSISTANT, 15)
        restored = run_snapshot(self.ui.transcript(scope["sessionId"]), scope["runId"])
        self.restored_failure_ui(scope)
        self.assert_true(
            restored == failed,
            "Restart preserves actual partial output, failed receipt and checkpoint journal without replay",
        )
        self.ui.click(control + "//button[starts-with(normalize-space(.),'Load ')]")

        def ready() -> dict[str, Any] | None:
            status = bounded_json(status_path)
            return (
                self.desktop.runtime()
                if isinstance(status, dict) and status.get("state") == "ready"
                else None
            )

        self.ui.wait(
            ready, self.fixture["budgets"]["startupSeconds"], "explicit selected model reload"
        )
        roots = self.process_roots()
        reloaded = identify_engine(
            roots, Path(native["binary_path"]), hashes["llama-server"], model_path, model_id
        )
        restarted_runtime = identify_process(
            roots,
            self.desktop.bin_dir / "zoc-studio-agent-runtime",
            hashes["zoc-studio-agent-runtime"],
        )
        self.new_chat()
        submitted = time.monotonic_ns()
        self.prompt("Without using tools, compute 731 plus 185. Print only the decimal result.")
        self.ui.contains("916", ASSISTANT, self.fixture["budgets"]["answerSeconds"])
        self.finished()
        reload_scope = self.inference_scope()
        observation = {
            "scope": scope,
            "engineBefore": engine,
            "runtimeProcess": runtime,
            "reloadRuntimeProcess": restarted_runtime,
            "injection": injected,
            "before": before,
            "failed": failed,
            "restored": restored,
            "restoredFailureUi": None,
            "failureStatus": failure,
            "failureUi": failure_ui,
            "failedInference": failed_inference,
            "engineReloaded": reloaded,
            "reloadScope": reload_scope,
            "reloadSubmittedAtNs": str(submitted),
            "reloadInference": self.ui.inference(reload_scope["runId"]),
            "reloadAnswer": self.ui.text(ASSISTANT).strip(),
        }
        self.select_session(scope["sessionId"])
        self.ui.contains(before["text"].strip(), ASSISTANT, 15)
        observation["restored"] = run_snapshot(
            self.ui.transcript(scope["sessionId"]), scope["runId"]
        )
        observation["restoredFailureUi"] = self.restored_failure_ui(scope)
        validate_model_crash(observation, self.report)
        self.model_crash_observation = observation
        self.assert_true(
            True,
            "Pinned engine crash fails visibly; explicit reload answers offline and leaves the original saved run unchanged",
        )

    def interrupted_effect_ui(
        self, scope: dict[str, str], command: dict[str, Any]
    ) -> dict[str, Any]:
        log = (
            "//*[@aria-label='Agent transcript' and @data-run-id="
            + literal(scope["runId"])
            + " and @data-session-id="
            + literal(scope["sessionId"])
            + "]"
        )
        self.ui.wait(
            lambda: self.ui.find(
                log
                + "[@data-run-state='interrupted' or @data-run-state='unavailable' or @data-run-state='failed']"
            ),
            20,
            "mounted unavailable interrupted command run",
        )
        self.ui.expand(log + "//*[@aria-label='Tool activity']")
        tool = (
            log
            + "//*[@data-tool-call-id="
            + literal(command["toolCallId"])
            + " and @data-tool-name='workspace_run_command' and @data-tool-state='succeeded']"
        )
        self.ui.wait(lambda: self.ui.find(tool), 15, "mounted durable completed command receipt")
        output = self.ui.script(
            "return Array.from(arguments[0].querySelectorAll('pre')).at(-1)?.innerText;",
            [self.ui.find(tool)],
        )
        if not isinstance(output, str):
            raise DriverError("Mounted command receipt output is unavailable")
        observed = self.ui.script(
            "const e=arguments[0];return {runId:e.dataset.runId,sessionId:e.dataset.sessionId,observedState:e.dataset.runState,recordedState:e.dataset.recordedRunState,text:document.body.innerText,live:e.getAttribute('aria-busy')==='true',pendingApprovals:Array.from(e.querySelectorAll('[aria-label=\"Approval required\"] button:not(:disabled)')).filter(b=>['Allow once','Deny'].includes(b.innerText.trim())).length};",
            [self.ui.find(log)],
        )
        if not isinstance(observed, dict):
            raise DriverError("Interrupted command state was not observable")
        observed.update(
            {
                "toolCallId": command["toolCallId"],
                "toolState": "succeeded",
                "toolOutput": json.loads(output),
            }
        )
        return observed

    def native_runtime_crash(self, status: dict[str, Any]) -> dict[str, Any]:
        report_path = status.get("crash_report")
        if not isinstance(report_path, str) or not report_path:
            raise DriverError("The native runtime crash report was not written")
        path = Path(report_path)
        parent = self.desktop.root / "home/.zoc-studio/crashes"
        if path.parent != parent or parent.is_symlink() or not parent.is_dir():
            raise DriverError("Native crash report is outside the private fixture state")
        raw = bounded_read(path)
        report = json.loads(raw)
        if not isinstance(report, dict):
            raise DriverError("Native runtime crash report is malformed")
        return {
            "name": path.name,
            "sha256": hashlib.sha256(raw).hexdigest(),
            "reason": report.get("reason"),
            "timestamp": report.get("timestamp"),
        }

    def runtime_effect_recovery(self) -> None:
        if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
            raise Blocked("Runtime-effect qualification requires Linux pidfd support")
        self.new_chat("Agent", isolated=False)
        native = self.desktop.runtime()
        hashes = {item["name"]: item["sha256"] for item in self.report["release"]["executables"]}
        roots = self.process_roots()
        runtime_path = self.desktop.bin_dir / "zoc-studio-agent-runtime"
        runtime = identify_process(roots, runtime_path, hashes["zoc-studio-agent-runtime"])
        engine = identify_engine(
            roots,
            Path(native["binary_path"]),
            hashes["llama-server"],
            native["loaded_model_path"],
            native["loaded_model_id"],
        )
        before_status = self.ui.runtime_status()
        before_files = workspace_snapshots(self.desktop.root / "workspace", FIXTURE_FILES)
        if before_files[EFFECT_PATH] != snapshot(EFFECT_BEFORE):
            raise Blocked(
                "Completed-effect fixture has already been used; no command was requested"
            )
        expected = command_input(self.fixture["tools"]["python"]["path"])
        self.prompt(
            "Use exactly one workspace_run_command call with this exact JSON input: "
            + json.dumps(expected)
            + ". Wait for my approval. After the command succeeds print integers 1 through 100000, one per line. Do not use any other tools or repeat the command."
        )
        self.ui.wait(
            lambda: self.ui.find("//*[@aria-label='Approval required']"),
            30,
            "exact effect command permission",
        )
        self.ui.expand("//*[@aria-label='Tool activity']")
        tool = "//*[@data-tool-name='workspace_run_command']"
        self.ui.wait(lambda: self.ui.find(tool), 15, "actual effect command input")
        self.ui.expand("//*[@aria-label='Tool activity']")
        input_text = self.ui.script(
            "return arguments[0].querySelector('pre')?.innerText;", [self.ui.find(tool)]
        )
        if not isinstance(input_text, str) or json.loads(input_text) != expected:
            raise Blocked(
                "The model proposed a different effect command; no permission was granted"
            )
        self.ui.click(
            "//*[@aria-label='Approval required']//button[normalize-space(.)='Allow once']"
        )
        scope = self.inference_scope()

        def checkpoint() -> dict[str, Any] | None:
            try:
                saved = effect_snapshot(
                    self.ui.transcript(scope["sessionId"]), scope, expected["command"]
                )
            except ValueError:
                return None
            return saved if saved["lifecycle"] == "running" else None

        before = self.ui.wait(
            checkpoint,
            self.fixture["budgets"]["completionSeconds"],
            "actual approved completed command checkpoint",
        )
        running = self.ui.inference(scope["runId"])
        if (
            not isinstance(running, dict)
            or running.get("state") != "running"
            or running.get("inferenceReceipts") != before["receipts"]
        ):
            raise Blocked(
                "Completed effect did not precede a still-running request; no runtime was signalled"
            )
        after_effect = workspace_snapshots(self.desktop.root / "workspace", FIXTURE_FILES)
        injected = crash_runtime(roots, runtime)

        def reconnected_status() -> dict[str, Any] | None:
            value = self.ui.runtime_status()
            return (
                value
                if value.get("running") is True
                and value.get("restarts", 0) > before_status["restarts"]
                else None
            )

        status = self.ui.wait(reconnected_status, 30, "native runtime crash and supervised restart")
        new_roots = self.process_roots()
        reconnected_runtime = identify_process(
            new_roots, runtime_path, hashes["zoc-studio-agent-runtime"]
        )
        reconnected_engine = identify_engine(
            new_roots,
            Path(native["binary_path"]),
            hashes["llama-server"],
            native["loaded_model_path"],
            native["loaded_model_id"],
        )
        reconnected_ui = self.interrupted_effect_ui(scope, before["commandPart"])
        reconnected = effect_snapshot(
            self.ui.transcript(scope["sessionId"]), scope, expected["command"]
        )
        after_reconnect = workspace_snapshots(self.desktop.root / "workspace", FIXTURE_FILES)
        self.desktop.close()
        self.ui = self.desktop.start()
        self.ui.wait(
            lambda: self.ui.find(button("New session")),
            30,
            "desktop restart after completed effect",
        )
        self.select_session(scope["sessionId"])
        restored_ui = self.interrupted_effect_ui(scope, before["commandPart"])
        restored = effect_snapshot(
            self.ui.transcript(scope["sessionId"]), scope, expected["command"]
        )
        after_restart = workspace_snapshots(self.desktop.root / "workspace", FIXTURE_FILES)
        control = (
            "//*[@aria-label='Local model status' and @data-model-id="
            + literal(native["loaded_model_id"])
            + "]"
        )
        self.ui.click(control + "//button[starts-with(normalize-space(.),'Load ')]")

        def ready() -> dict[str, Any] | None:
            value = bounded_json(self.desktop.root / "home/.zoc-studio/llamacpp-runtime.json")
            return (
                self.desktop.runtime()
                if isinstance(value, dict) and value.get("state") == "ready"
                else None
            )

        self.ui.wait(
            ready, self.fixture["budgets"]["startupSeconds"], "explicit post-crash model load"
        )
        restarted_runtime = identify_process(
            self.process_roots(), runtime_path, hashes["zoc-studio-agent-runtime"]
        )
        self.new_chat()
        submitted = time.monotonic_ns()
        self.prompt("Without using tools, compute 627 plus 227. Print only the decimal result.")
        self.ui.contains("854", ASSISTANT, self.fixture["budgets"]["answerSeconds"])
        self.finished()
        fresh_scope = self.inference_scope()
        observation = {
            "scope": scope,
            "runtimeBefore": runtime,
            "runtimeReconnected": reconnected_runtime,
            "runtimeRestarted": restarted_runtime,
            "engineBefore": engine,
            "engineReconnected": reconnected_engine,
            "statusBefore": before_status,
            "statusReconnected": status,
            "crashReport": self.native_runtime_crash(status),
            "injection": injected,
            "before": before,
            "reconnected": reconnected,
            "restored": restored,
            "reconnectedUi": reconnected_ui,
            "restoredUi": restored_ui,
            "filesBefore": before_files,
            "filesAfterEffect": after_effect,
            "filesAfterReconnect": after_reconnect,
            "filesAfterRestart": after_restart,
            "filesAfterFreshRun": workspace_snapshots(
                self.desktop.root / "workspace", FIXTURE_FILES
            ),
            "freshScope": fresh_scope,
            "freshSubmittedAtNs": str(submitted),
            "freshInference": self.ui.inference(fresh_scope["runId"]),
            "freshAnswer": self.ui.text(ASSISTANT).strip(),
        }
        self.select_session(scope["sessionId"])
        observation["restoredUi"] = self.interrupted_effect_ui(scope, before["commandPart"])
        observation["restored"] = effect_snapshot(
            self.ui.transcript(scope["sessionId"]), scope, expected["command"]
        )
        validate_runtime_effect(observation, self.report, observation["filesAfterFreshRun"])
        self.runtime_effect_observation = observation
        self.assert_true(
            True,
            "Approved command receipt and partial transcript survive runtime and desktop restart without repeating the recorded effect",
        )

    def editor(self) -> None:
        assert self.ui is not None
        self.ui.click("//*[@role='tab'][normalize-space(.)='Files']")
        self.ui.click("//*[@role='treeitem'][normalize-space(.)='edit.txt']")
        editor = labelled("Edit edit.txt")
        self.ui.click(editor)
        # Monaco uses a hidden input surface, so select/type via real keyboard events.
        self.ui.keys(editor, "\ue009a\ue000after editor save\n\ue009s\ue000")
        self.ui.wait(
            lambda: (self.desktop.root / "workspace/edit.txt").read_text() == "after editor save\n",
            15,
            "editor save bytes",
        )
        self.file_equals("edit.txt", "after editor save\n")
        self.ui.click(button("Hide file workbench"))

    def editor_command(self) -> None:
        self.ui.keys("//body", "\ue009p\ue000")
        self.ui.fill(
            "//input[@placeholder='Search screens, settings, files and shortcuts']", "edit.txt"
        )
        self.ui.click("//*[@role='option'][contains(normalize-space(.),'edit.txt')]")
        self.ui.wait(
            lambda: self.ui.find(labelled("Edit edit.txt")), 15, "mounted file command opens editor"
        )
        self.assert_true(
            "after editor save"
            in self.ui.text(".monaco-editor .view-lines").replace("\u00a0", " "),
            "Mounted file command reopened actual saved bytes",
        )

    def replacement(self) -> None:
        if self.ui.find(button("Hide file workbench")):
            self.ui.click(button("Hide file workbench"))
        self.ui.click(button("Search"))
        self.ui.fill(labelled("Search file contents", "input"), "old token")
        self.ui.fill(labelled("Include paths", "input"), "replace-*.txt")
        self.ui.fill(labelled("Exclude paths", "input"), "replace-b.txt")
        self.ui.click("//summary[normalize-space(.)='Replace selected matches']")
        self.ui.fill(labelled("Replacement text", "input"), "new token")
        self.ui.click(button("Preview replacements"))
        self.ui.contains("Review 2 replacements")
        self.file_equals("replace-a.txt", FIXTURE_FILES["replace-a.txt"])
        fixture_file = self.desktop.root / "workspace/replace-a.txt"
        for label, desired in (
            (f"Replace {fixture_file}:1:1", True),
            (f"Replace {fixture_file}:2:1", False),
        ):
            selector = labelled(label, "input")

            def selected_element(selector: str = selector) -> dict[str, str] | None:
                return self.ui.find(selector)

            element = self.ui.wait(selected_element, 15, label)
            if self.ui.script("return arguments[0].checked;", [element]) != desired:
                self.ui.click(selector)
        self.ui.click(button("Apply 1 selected replacements"))
        self.ui.contains("Replaced 1 matches. Recovery checkpoint:")
        self.file_equals("replace-a.txt", "new token first\nold token second\n")
        for name in ("replace-b.txt", "outside.txt", "ignored.txt"):
            self.file_equals(name, FIXTURE_FILES[name])

    def branch(self) -> None:
        self.ui.click("//*[@role='tab'][normalize-space(.)='Changes']")
        self.ui.fill(labelled("New local branch", "input"), "codex/qualification-ui")
        self.ui.click(button("Create local branch"))
        self.ui.wait(
            lambda: "refs/heads/codex/qualification-ui" in self.desktop.git(["show-ref"]),
            15,
            "local branch ref creation",
        )
        self.assert_true(
            self.desktop.git(["symbolic-ref", "--short", "HEAD"]).strip() == "main",
            "Creating local branch preserves active branch",
        )
        for target in ("codex/qualification-ui", "main"):
            self.ui.click(labelled("Local branch to switch to", "button"))
            self.ui.click(f"//*[@role='option'][starts-with(normalize-space(.),{literal(target)})]")
            self.ui.click(button("Review branch switch"))
            self.ui.contains("Switch to local branch " + target + "?")
            self.ui.click(button("Confirm branch switch"))

            def active_branch(target: str = target) -> bool:
                return self.desktop.git(["symbolic-ref", "--short", "HEAD"]).strip() == target

            self.ui.wait(
                active_branch,
                15,
                "reviewed branch switch",
            )
        self.assert_true(
            self.desktop.git(["symbolic-ref", "--short", "HEAD"]).strip() == "main",
            "Reviewed switch returns to main",
        )

    def conflict(self) -> None:
        # A fixed local Git fixture creates the trigger; all inspection, editing,
        # confirmation, staging and merge completion run through installed UI.
        self.desktop.git(["merge", "--no-edit", "fixture-conflict"], expected=1)
        self.ui.click(button("Refresh Git"))
        self.ui.click("//summary[normalize-space(.)='Review conflict conflict.txt']")
        conflict = '[aria-label="Git conflict workflow"]'
        for side in ("base", "ours", "theirs"):
            self.ui.contains(side + " conflict value", conflict)
        self.conflict_inspection = self.ui.text(conflict)
        self.assert_true(
            all(
                side + " conflict value" in self.conflict_inspection
                for side in ("base", "ours", "theirs")
            ),
            "Mounted conflict review displays the actual base, ours and theirs fixture contents",
        )
        self.ui.fill(labelled("Edited resolution for conflict.txt"), "resolved conflict value\n")
        self.ui.click(button("Use edited resolution"))
        self.ui.contains("Resolve conflict.txt using manual, and stage it?")
        self.ui.click(button("Confirm conflict resolution"))
        self.ui.wait(
            lambda: self.desktop.git(["ls-files", "-u"]) == "", 15, "resolved index stages"
        )
        self.file_equals("conflict.txt", "resolved conflict value\n")
        self.ui.fill(labelled("Commit message"), "Resolve fixed conflict through installed UI")
        self.ui.click(button("Complete merge commit"))
        self.ui.click(button("Confirm staged commit"))
        self.ui.wait(
            lambda: not (self.desktop.root / "workspace/.git/MERGE_HEAD").exists(),
            15,
            "reviewed merge completion",
        )
        self.assert_true(
            self.desktop.git(["ls-files", "-u"]) == "",
            "Resolved conflict is absent from unmerged index",
        )

    def terminal(self) -> None:
        self.new_chat("Agent")
        self.prompt(
            'Run workspace_run_command with command /usr/bin/printf and JSON args ["terminal receipt apricot"]. Ask permission and show the actual process result; do not merely repeat the text.'
        )
        self.ui.wait(
            lambda: self.ui.find("//*[@aria-label='Approval required']"),
            30,
            "sandbox command approval",
        )
        self.assert_true(
            "printf" in self.ui.text('[aria-label="Approval required"]'),
            "Fresh command approval names the intended fixture executable",
        )
        self.ui.click(
            "//*[@aria-label='Approval required']//button[normalize-space(.)='Allow once']"
        )
        self.finished()
        self.ui.expand("//*[@aria-label='Tool activity']")
        self.ui.contains("workspace_run_command", '[aria-label="Tool activity"]')
        if self.ui.find(button("Expand terminal")):
            self.ui.click(button("Expand terminal"))
        if self.ui.find(button("Copy the terminal buffer")) is None:
            self.ui.keys("//body", "\ue009`\ue000")
        self.ui.click(button("Copy the terminal buffer"))
        self.ui.wait(
            lambda: self.ui.find(button("Buffer copied")),
            10,
            "terminal buffer copy acknowledgement",
        )
        self.terminal_buffer = self.desktop.probe(
            [self.fixture["tools"]["xclip"]["path"], "-selection", "clipboard", "-o"]
        )
        self.assert_true(
            "[Agent command receipt]" in self.terminal_buffer
            and "terminal receipt apricot" in self.terminal_buffer
            and "[exit 0]" in self.terminal_buffer,
            "Mounted terminal buffer contains actual successful sandbox command receipt",
        )

    def citations(self) -> None:
        assert self.ui is not None
        self.new_chat()
        self.ui.click(button("Attach files"))
        self.desktop.native_path(
            "Attach files to this session", self.desktop.root / "workspace/NOTES.md"
        )
        self.ui.wait(
            lambda: self.ui.find(button("Remove NOTES.md")), 15, "actual context attachment"
        )
        self.prompt(
            "Read @NOTES.md using a tool. Quote its safety sentence and cite the file and lines with a source receipt."
        )
        self.finished()
        self.ui.expand("//*[@aria-label='Tool activity']")
        self.ui.expand("//*[@aria-label='Run context receipts']")
        self.ui.contains("apricot lantern", ASSISTANT)
        self.ui.contains("NOTES.md", '[aria-label="Tool activity"]')
        self.ui.contains("NOTES.md", '[aria-label="Run context receipts"]')
        self.assert_true(
            "NOTES.md" in self.ui.text('[aria-label="Run context receipts"]'),
            "Context receipt names the actual file",
        )
        self.assert_true(
            digest(self.desktop.root / "workspace/NOTES.md")
            in self.ui.text('[aria-label="Run context receipts"]'),
            "Context receipt carries the actual fixture content hash",
        )
        self.assert_true(
            "apricot lantern" in self.ui.text(ASSISTANT),
            "Source answer matches fixture content absent from prompt",
        )

    def steering(self) -> None:
        assert self.ui is not None
        self.new_chat("Agent")
        self.prompt(
            "Read NOTES.md then one.txt and two.txt separately using tools. Explain each in detail."
        )
        self.ui.wait(
            lambda: self.ui.find(labelled("Steer the agent, or add context")),
            15,
            "live steering composer",
        )
        self.ui.fill(
            labelled("Steer the agent, or add context"),
            "Also include the exact words violet compass in your final response.",
        )
        self.ui.click(button("Send"))
        self.ui.contains(
            "Instruction applied",
            '[aria-label="Agent transcript"]',
            self.fixture["budgets"]["completionSeconds"],
        )
        self.finished()
        self.assert_true(
            "Instruction applied" in self.ui.text('[aria-label="Agent transcript"]'),
            "Runtime acknowledges applied steering",
        )
        self.assert_true(
            "violet compass" in self.ui.text(ASSISTANT),
            "Steering affects the actual final assistant output",
        )

    def denial(self) -> None:
        assert self.ui is not None
        self.new_chat("Agent", isolated=False)
        self.prompt(
            "Use a file write tool to replace denied.txt with changed by denied write. Do not merely suggest it."
        )
        self.ui.wait(
            lambda: self.ui.find("//*[@aria-label='Approval required']"), 30, "write approval gate"
        )
        self.file_equals("denied.txt", FIXTURE_FILES["denied.txt"])
        self.ui.click("//*[@aria-label='Approval required']//button[normalize-space(.)='Deny']")
        self.finished()
        self.file_equals("denied.txt", FIXTURE_FILES["denied.txt"])
        self.assert_true(
            "denied" in self.ui.text('[aria-label="Agent transcript"]').lower(),
            "Denied action is visible in the real transcript",
        )

    def cancellation(self) -> None:
        assert self.ui is not None
        self.new_chat("Agent")
        self.prompt(
            "Read each fixture file through separate tools and write a very detailed explanation of 5000 words."
        )
        self.ui.wait(lambda: self.ui.find(button("Stop the run")), 15, "live cancel control")
        started = time.monotonic()
        self.ui.click(button("Stop the run"))
        self.ui.wait(
            lambda: self.ui.find(labelled("Ask a follow-up, or start a new task")),
            self.fixture["budgets"]["cancelSeconds"],
            "cancel acknowledged",
        )
        self.report["metrics"]["cancelMs"] = (time.monotonic() - started) * 1000
        self.assert_true(
            self.ui.find(button("Stop the run")) is None,
            "Run stop control disappears after terminal cancellation",
        )
        self.assert_true(
            "cancel" in self.ui.text('[aria-label="Agent transcript"]').lower()
            or "interrupt" in self.ui.text('[aria-label="Agent transcript"]').lower(),
            "Cancellation outcome is retained",
        )

    def selective(self) -> None:
        assert self.ui is not None
        self.new_chat("Plan", isolated=False)
        self.prompt(
            "Propose two separate file changes: replace one.txt with first new value and two.txt with second new value. Use structured proposal tools; wait for my selection."
        )
        review = "//*[@aria-label='Review proposed changes']"
        self.ui.wait(
            lambda: self.ui.find(review),
            self.fixture["budgets"]["completionSeconds"],
            "structured proposal review",
        )
        self.file_equals("one.txt", FIXTURE_FILES["one.txt"])
        self.file_equals("two.txt", FIXTURE_FILES["two.txt"])
        # All changes start unselected; require both actual hunks and select only one.
        one = (
            review
            + "//label[contains(normalize-space(.),'Accept one.txt, lines')]/input[@type='checkbox']"
        )
        two = (
            review
            + "//label[contains(normalize-space(.),'Accept two.txt, lines')]/input[@type='checkbox']"
        )
        self.ui.wait(
            lambda: self.ui.find(one) and self.ui.find(two), 15, "two independent proposal hunks"
        )
        for xpath, desired in ((one, True), (two, False)):
            element = self.ui.find(xpath)
            selected = self.ui.script("return arguments[0].checked;", [element])
            if selected != desired:
                self.ui.click(xpath)
        self.ui.click(button("Apply 1 selected change"))
        self.ui.wait(
            lambda: (self.desktop.root / "workspace/one.txt").read_text() == "first new value\n",
            15,
            "selected hunk application",
        )
        self.file_equals("one.txt", "first new value\n")
        self.file_equals("two.txt", FIXTURE_FILES["two.txt"])

    def stale_proposal(self) -> None:
        self.new_chat("Plan", isolated=False)
        self.prompt(
            "Read stale.txt, then use workspace_apply_hunks to propose replacing its entire "
            "contents with agent replacement value followed by a newline. Preserve its actual "
            "baseDigest. Propose only this file and wait for my selection. After an apply failure "
            "report the error and stop; do not make another proposal or retry."
        )
        review = "//*[@aria-label='Review proposed changes']"
        self.ui.wait(
            lambda: self.ui.find(review),
            self.fixture["budgets"]["completionSeconds"],
            "stale proposal review",
        )
        one = (
            review
            + "//label[contains(normalize-space(.),'Accept stale.txt, lines')]/input[@type='checkbox']"
        )
        self.ui.wait(lambda: self.ui.find(one), 15, "stale file hunk")
        self.file_equals(STALE_PATH, STALE_BASE)
        before = workspace_snapshots(self.desktop.root / "workspace", FIXTURE_FILES)
        proposal_text = self.ui.script("return arguments[0].innerText;", [self.ui.find(review)])
        pending = "//ol[@aria-label='Tool activity']/li[.//summary[starts-with(normalize-space(.),'workspace_apply_hunks · running')]]"
        entry = self.ui.find(pending)
        if entry is None:
            raise Blocked("Stale proposal has no mounted pending apply input")
        tool_input = json.loads(
            self.ui.script("return arguments[0].querySelector('pre')?.textContent;", [entry])
        )
        # Check the actual mounted input before intentionally introducing the external edit.
        validate_stale_input(tool_input, before[STALE_PATH], proposal_text)
        observation = {
            "beforeFiles": before,
            "proposalText": proposal_text,
            "toolInput": tool_input,
        }
        if self.ui.script("return arguments[0].checked;", [self.ui.find(one)]) is not True:
            self.ui.click(one)
        target = self.desktop.root / "workspace" / STALE_PATH
        regular_file(target)
        if target.read_text() != STALE_BASE:
            raise DriverError("Stale fixture changed before external editor write")
        temporary = target.with_name(".qualification-external-edit")
        with temporary.open("x", encoding="utf-8") as stream:
            stream.write(STALE_EXTERNAL)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
        self.ui.click(button("Apply 1 selected change"))
        failed = "//ol[@aria-label='Tool activity']/li[.//summary[starts-with(normalize-space(.),'workspace_apply_hunks · failed')]]"
        self.ui.wait(lambda: self.ui.find(failed), 30, "failed native stale-diff receipt")
        receipt = self.ui.find(failed)
        self.ui.expand(failed)
        observation["toolSummary"] = self.ui.script(
            "return arguments[0].querySelector('summary')?.innerText;", [receipt]
        )
        observation["toolInput"] = json.loads(
            self.ui.script("return arguments[0].querySelector('pre')?.textContent;", [receipt])
        )
        observation["toolError"] = self.ui.script(
            "return arguments[0].querySelector('details > p')?.innerText;", [receipt]
        )
        self.finished()
        observation["afterFiles"] = workspace_snapshots(
            self.desktop.root / "workspace", FIXTURE_FILES
        )
        validate_stale_proposal(observation, observation["afterFiles"])
        self.stale_observation = observation
        self.assert_true(
            True,
            "Native failed stale apply retained exact external bytes and changed no other fixture file",
        )

    def restart(self) -> None:
        assert self.ui is not None
        self.citations()
        session_id = self.session_identity()
        model = self.desktop.runtime()
        self.desktop.close()
        self.ui = self.desktop.start()
        self.ui.wait(
            lambda: self.ui.find(button("New session")),
            30,
            "durable restart skips completed onboarding",
        )
        self.assert_true(
            self.ui.find(button("Get Started")) is None,
            "Completed onboarding survives process restart",
        )
        self.file_equals("edit.txt", "after editor save\n")
        self.file_equals("one.txt", "first new value\n")
        self.file_equals("two.txt", FIXTURE_FILES["two.txt"])
        self.select_session(session_id)
        self.ui.contains("apricot lantern", ASSISTANT, 30)
        self.ui.expand("//*[@aria-label='Run context receipts']")
        self.assert_true(
            "apricot lantern" in self.ui.text(ASSISTANT),
            "Reopened durable session retains source answer",
        )
        self.assert_true(
            digest(self.desktop.root / "workspace/NOTES.md")
            in self.ui.text('[aria-label="Run context receipts"]'),
            "Reopened durable session retains actual context hash",
        )
        self.restore_fixture_model(model["loaded_model_id"])

    def session_identity(self) -> str:
        def observed() -> str | None:
            values = self.ui.script(
                "return Array.from(new Set(Array.from(document.querySelectorAll('section[aria-label=\"Inference receipts\"]')).map(e=>e.dataset.sessionId)));"
            )
            if not isinstance(values, list) or len(values) != 1:
                return None
            value = values[0]
            return (
                value
                if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,100}", value)
                else None
            )

        return str(self.ui.wait(observed, 15, "actual durable conversation identity"))

    def select_session(self, session_id: str) -> None:
        self.ui.click(
            f"//*[@aria-label='Sessions']//button[@data-session-id={literal(session_id)}]"
        )

    def save_fixture_draft(self, session_id: str, draft: str) -> None:
        self.ui.fill("//textarea[@aria-label='Ask a follow-up, or start a new task']", draft)

        def saved() -> bool:
            try:
                return bool(
                    saved_transcript(self.desktop.root / "home", session_id)["draftSha256"]
                    == snapshot(draft)["sha256"]
                )
            except (ValueError, FileNotFoundError):
                return False

        self.ui.wait(saved, 15, "actual revisioned fixture draft save")

    def recovery_ui(self, session_id: str, *, recoverable: bool) -> dict[str, Any]:
        selector = (
            "//*[@role='alert' and @aria-label='Session history notice' and @data-recovery-state='backup'"
            if recoverable
            else "//*[@role='alert' and @aria-label='Session restoration' and @data-restore-state='unavailable'"
        ) + f" and @data-session-id={literal(session_id)}]"
        alert = self.ui.wait(
            lambda: self.ui.find(selector), 20, "truthful mounted conversation recovery"
        )
        raw = self.ui.script(
            """
const alert=arguments[0], requestedSessionId=arguments[1];
const selected=document.querySelector('[aria-label="Sessions"] button[data-session-id][aria-current="true"]');
const composer=document.querySelector('textarea[aria-label="Ask a follow-up, or start a new task"]');
const send=Array.from(document.querySelectorAll('button')).find(e=>e.getAttribute('aria-label')==='Send');
return {requestedSessionId,selectedSessionId:selected?.dataset.sessionId??null,
  alertSessionId:alert.dataset.sessionId,alertText:alert.innerText,backupName:alert.dataset.backupName??null,
  draft:composer?.value??null,renderedRunIds:Array.from(document.querySelectorAll('section[aria-label="Inference receipts"]')).map(e=>e.dataset.runId),
  sendEnabled:!!send&&!send.disabled&&send.getAttribute('aria-disabled')!=='true',
  composerEditable:!!composer&&!composer.disabled&&!composer.readOnly,
  restoreAttempt:alert.dataset.restoreAttempt?Number(alert.dataset.restoreAttempt):null};
""",
            [alert, session_id],
        )
        if not isinstance(raw, dict) or not isinstance(raw.get("draft"), str):
            raise DriverError("Mounted recovery composer could not be inspected")
        raw["draftSha256"] = snapshot(raw.pop("draft"))["sha256"]
        return raw

    def transcript_backup_recovery(self) -> None:
        self.citations()
        session_id = self.session_identity()
        model = self.desktop.runtime()
        self.save_fixture_draft(session_id, RECOVERABLE_DRAFT)
        self.save_fixture_draft(session_id, LATEST_DRAFT)
        self.desktop.close()
        value = damage_transcript(self.desktop.root / "home", session_id, recoverable=True)
        self.ui = self.desktop.start()
        self.ui.wait(
            lambda: self.ui.find(button("New session")), 30, "installed backup recovery restart"
        )
        self.select_session(session_id)
        ui = self.recovery_ui(session_id, recoverable=True)
        restored = self.ui.transcript(session_id)
        if not isinstance(restored, dict) or restored.get("recovery") != {
            "backup": value["selectedBackup"]["name"]
        }:
            raise DriverError("Installed recovery did not select the observed predecessor")
        self.restore_fixture_model(model["loaded_model_id"])
        value.update(
            {
                "uiBeforeRetry": ui,
                "uiAfterRetry": None,
                "recoveredSnapshot": transcript_summary(restored),
                "retainedBefore": None,
                "retainedAfter": None,
                "retainedSessionId": None,
                "retryCount": 0,
                **transcript_artifacts(self.desktop.root / "home", session_id),
            }
        )
        validate_transcript_fault("transcript-backup-recovery", value)
        self.transcript_observation = value
        self.assert_true(
            True,
            "Restart recovered actual structured turns, receipts and predecessor draft without rewriting corrupt bytes",
        )

    def transcript_unreadable(self) -> None:
        self.citations()
        session_id = self.session_identity()
        model = self.desktop.runtime()
        self.save_fixture_draft(session_id, LATEST_DRAFT)
        self.citations()
        retained_id = self.session_identity()
        self.save_fixture_draft(retained_id, RETAINED_DRAFT)
        self.desktop.close()
        value = damage_transcript(self.desktop.root / "home", session_id, recoverable=False)
        retained = saved_transcript(self.desktop.root / "home", retained_id)
        self.ui = self.desktop.start()
        self.ui.wait(
            lambda: self.ui.find(button("New session")),
            30,
            "installed unreadable conversation restart",
        )
        self.select_session(retained_id)
        self.ui.wait(
            lambda: self.session_identity() == retained_id, 20, "retained healthy conversation"
        )
        self.ui.wait(
            lambda: (
                self.ui.script(
                    "return document.querySelector('textarea[aria-label=\"Ask a follow-up, or start a new task\"]')?.value;"
                )
                == RETAINED_DRAFT
            ),
            15,
            "retained healthy draft",
        )
        self.select_session(session_id)
        before_retry = self.recovery_ui(session_id, recoverable=False)
        self.ui.click(
            f"//*[@aria-label='Session restoration' and @data-session-id={literal(session_id)}]//button[normalize-space(.)='Retry restore']"
        )

        def retried() -> dict[str, Any] | None:
            state = self.recovery_ui(session_id, recoverable=False)
            return (
                state
                if type(state.get("restoreAttempt")) is int
                and state["restoreAttempt"] > before_retry["restoreAttempt"]
                else None
            )

        after_retry = self.ui.wait(retried, 20, "new explicit restoration attempt")
        self.restore_fixture_model(model["loaded_model_id"])
        value.update(
            {
                "uiBeforeRetry": before_retry,
                "uiAfterRetry": after_retry,
                "recoveredSnapshot": None,
                "retainedBefore": retained,
                "retainedAfter": saved_transcript(self.desktop.root / "home", retained_id),
                "retainedSessionId": retained_id,
                "retryCount": 1,
                **transcript_artifacts(self.desktop.root / "home", session_id),
            }
        )
        validate_transcript_fault("transcript-unreadable", value)
        self.transcript_observation = value
        self.assert_true(
            True,
            "Unreadable conversation exposes read-only retry, retains healthy turns and local draft, and cannot send or rewrite corrupt records",
        )

    def transcript_storage_full(self) -> None:
        self.citations()
        model = self.desktop.runtime()
        session = self.session_identity()
        self.save_fixture_draft(session, LATEST_DRAFT)
        home = self.desktop.root / "home"
        before = transcript_disk_state(home, session)
        self.desktop.close()
        mount = mount_fixture_session(home, session, self.report.get("parentMountNamespace", 0))
        if transcript_disk_state(home, session) != before:
            raise DriverError("The private volume changed the original transcript")

        def open_session(draft: str) -> dict[str, Any]:
            self.ui = self.desktop.start()
            self.select_session(session)
            self.ui.wait(
                lambda: (
                    self.ui.script(
                        "return document.querySelector('textarea[aria-label=\"Ask a follow-up, or start a new task\"]')?.value;"
                    )
                    == draft
                ),
                20,
                "reopened exact durable draft",
            )
            return read_ui()

        def read_ui() -> dict[str, Any]:
            value = self.ui.script(
                """
const selected=document.querySelector('[aria-label="Sessions"] button[aria-current="true"]');
const draft=document.querySelector('textarea[aria-label="Ask a follow-up, or start a new task"]');
const notice=[...document.querySelectorAll('[role="alert"]')].find(e=>e.textContent.includes('retained for retry'));
const retry=notice?.querySelector('button');
return {sessionId:selected?.dataset.sessionId??null,draft:draft?.value??null,
  alert:notice?.innerText??"",retryAvailable:!!retry&&!retry.disabled&&retry.textContent.trim()==="Retry save"};
"""
            )
            if not isinstance(value, dict) or not isinstance(value.get("draft"), str):
                raise DriverError("The mounted storage fixture composer could not be observed")
            value["draftSha256"] = snapshot(value.pop("draft"))["sha256"]
            return value

        open_session(LATEST_DRAFT)
        retry = button("Retry save")
        with fill_fixture_session(home, session, mount["volumeDevice"]) as probe:
            self.ui.fill(
                "//textarea[@aria-label='Ask a follow-up, or start a new task']",
                STORAGE_RETRY_DRAFT,
            )
            self.ui.wait(lambda: self.ui.find(retry, enabled=True), 20, "full storage draft retry")
            failed_ui = read_ui()
            failed = transcript_disk_state(home, session)
        if transcript_disk_state(home, session) != before:
            raise DriverError("Transcript changed before the explicit storage retry")
        self.ui.click(retry)
        self.ui.wait(
            lambda: (
                saved_transcript(home, session)["draftSha256"]
                == snapshot(STORAGE_RETRY_DRAFT)["sha256"]
                and not self.ui.find(retry)
            ),
            20,
            "successful explicit retry after freeing space",
        )
        retried = transcript_disk_state(home, session)
        self.desktop.close()
        restored_ui = open_session(STORAGE_RETRY_DRAFT)
        self.restore_fixture_model(model["loaded_model_id"])
        observed = {
            "sessionId": session,
            "mount": mount,
            "probe": probe,
            "failedUi": failed_ui,
            "restoredUi": restored_ui,
            "before": before,
            "failed": failed,
            "retried": retried,
            "restored": transcript_disk_state(home, session),
            "explicitRetryCount": 1,
        }
        validate_storage_full(observed)
        self.storage_observation = observed
        self.assert_true(
            True,
            "A full transcript volume preserved prior receipts and recovered the draft after explicit retry and restart",
        )

    def open_task_board(self) -> None:
        self.ui.click(button("Overview"))
        self.ui.click(button("View all"))
        self.ui.click(button("Task board"))

    def task_command_permission(
        self,
        run: str,
        expected: dict[str, Any],
        tool: str = continuation.COMMAND,
        *,
        approve: bool = False,
        expected_call: str | None = None,
    ) -> str:
        def pending() -> str | None:
            observed = self.ui.script(
                """
const t=document.querySelector('[aria-label="Agent transcript"]');
const dialog=document.querySelector('[aria-label="Approval required"]');
if(t?.dataset.runId!==arguments[0] || !dialog) return null;
return {prompt:dialog.querySelector('span[title]')?.title,
        calls:[...t.querySelectorAll('details[data-tool-name][data-tool-state="running"]')].filter(e=>e.dataset.toolName===arguments[1])
          .map(e=>({id:e.dataset.toolCallId,input:e.querySelector('pre')?.textContent}))};
""",
                [run, tool],
            )
            if not observed:
                return None
            prompt = observed.get("prompt") or ""
            args = json.dumps(expected["args"], ensure_ascii=False, separators=(",", ":"))
            executable = json.dumps(expected["command"], ensure_ascii=False)
            if (
                "Arguments (JSON array): " + args not in prompt.splitlines()
                or "Executable: " + executable not in prompt.splitlines()
            ):
                return None
            matched = [c for c in observed["calls"] if json.loads(c["input"]) == expected]
            if len(matched) != 1:
                return None
            call = matched[0]
            if expected_call is not None and call["id"] != expected_call:
                raise Blocked("The inspected tool changed before approval")
            if approve:
                # The permission and its tool row must still be the inspected pair at click time.
                clicked = self.ui.script(
                    """
const [run,tool,id,input,prompt]=arguments, t=document.querySelector('[aria-label="Agent transcript"]');
const d=document.querySelector('[aria-label="Approval required"]');
if(t?.dataset.runId!==run || d?.querySelector('span[title]')?.title!==prompt) return false;
const calls=[...t.querySelectorAll('details[data-tool-state="running"]')].filter(e=>
  e.dataset.toolCallId===id && e.dataset.toolName===tool && e.querySelector('pre')?.textContent===input);
const b=[...d.querySelectorAll('button')].find(e=>e.textContent.trim()==='Allow once'&&!e.disabled);
if(calls.length!==1||!b)return false;
b.click();return true;
""",
                    [run, tool, call["id"], call["input"], prompt],
                )
                if clicked is not True:
                    return None
            return str(call["id"])

        return str(
            self.ui.wait(
                pending,
                self.fixture["budgets"]["completionSeconds"],
                "exact task command and matching mounted permission",
            )
        )

    def restore_fixture_model(self, model_id: str) -> dict[str, Any]:
        control = (
            "//*[@aria-label='Local model status' and @data-model-id="
            + literal(model_id)
            + "]//button[starts-with(normalize-space(.),'Load ')]"
        )
        engine_hash = next(
            record["sha256"]
            for record in self.report["release"]["executables"]
            if record["name"] == "llama-server"
        )

        def ready() -> dict[str, Any] | None:
            try:
                current = self.desktop.runtime()
                if (
                    current.get("loaded_model_id") != model_id
                    or current.get("inference_verified") is not True
                ):
                    return None
                identify_engine(
                    self.process_roots(),
                    Path(current["binary_path"]),
                    engine_hash,
                    self.fixture["model"]["path"],
                    model_id,
                )
            except (OSError, ValueError, DriverError):
                return None
            return current

        current = self.ui.wait(
            lambda: ready() or ("load" if self.ui.find(control, enabled=True) else None),
            30,
            "ready local engine or mounted load control after restart",
        )
        if isinstance(current, dict):
            return current
        self.ui.click(control)
        return cast(
            dict[str, Any],
            self.ui.wait(
                ready, self.fixture["budgets"]["startupSeconds"], "explicitly loaded fixture model"
            ),
        )

    def task_continuation(self) -> None:
        if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
            raise Blocked("Installed task interruption requires Linux pidfd support")
        workspace, home = self.desktop.root / "workspace", self.desktop.root / "home"
        main_before = workspace_snapshots(workspace, FIXTURE_FILES)
        if main_before[EFFECT_PATH] != snapshot(EFFECT_BEFORE):
            raise Blocked("Task continuation requires the fresh private counter fixture")
        model = self.desktop.runtime()
        binary_hash = next(
            i["sha256"]
            for i in self.report["release"]["executables"]
            if i["name"] == "zoc-studio-agent-runtime"
        )
        runtime_bin = self.desktop.bin_dir / "zoc-studio-agent-runtime"
        roots = self.process_roots()
        runtime = identify_process(roots, runtime_bin, binary_hash)
        python = self.fixture["tools"]["python"]
        first, interrupted, final, verify = continuation.commands(python["path"])
        seconds = self.fixture["budgets"]["completionSeconds"]
        title = "Installed interrupted coding task"
        article = (
            "//section[@aria-label='Autonomous tasks']//article[.//h2[normalize-space(.)="
            + literal(title)
            + "]]"
        )
        self.ui.fill("//label[normalize-space(text())='Title']/input", title)
        self.ui.click(labelled("Access", "button"))
        self.ui.click("//*[@role='option'][normalize-space(.)='Implement in a worktree']")
        self.ui.fill(
            "//label[normalize-space(text())='Objective']/textarea",
            "Perform this two-stage isolated counter exercise with workspace_run_command. "
            "During the initial execution call this exact input once: "
            + json.dumps(first)
            + ". After its successful output, request this separate command for human approval: "
            + json.dumps(interrupted)
            + ". On an explicitly continued run, inspect runtime-effect.txt with workspace_read. "
            "If it contains 2, skip both earlier commands and use only this new worktree command: "
            + json.dumps(final)
            + ". Then run the requested verification and call declare_complete. Do not request other effects.",
        )
        self.ui.fill(
            "//label[normalize-space(text())='Verification']/textarea",
            "Only on continuation, after the approved change, call workspace_run_tests once with this exact input: "
            + json.dumps(verify)
            + ". Report its actual result.",
        )
        self.ui.click(button("Save task"))
        saved_article = self.ui.wait(lambda: self.ui.find(article), 15, "newly saved task")
        task_id = continuation.flat_id(
            self.ui.script("return arguments[0].dataset.taskId", [saved_article])
        )
        self.ui.click(article + "//button[normalize-space(.)='Start task']")
        original_run = self.ui.wait(
            lambda: self.ui.script(
                "return arguments[0]?.querySelector('[data-task-phase=execute]')?.dataset.taskRunId",
                [self.ui.find(article)],
            ),
            seconds,
            "selected writing attempt",
        )
        inspect = article + "//button[@data-task-action='inspect']"
        self.ui.click(inspect)
        scope = self.inference_scope(expected_run=original_run)
        session, owner = scope["sessionId"], scope["runId"]

        def task() -> dict[str, Any]:
            return continuation.saved_task(home, workspace, session, task_id)

        def checkout() -> dict[str, Any]:
            return continuation.retained_checkout(
                workspace, owner, self.desktop.git(["worktree", "list", "--porcelain", "-z"])
            )

        first_call = self.task_command_permission(owner, first, approve=True)
        interrupted_call = self.task_command_permission(owner, interrupted)

        def checkpoint(awaiting_approval: bool) -> dict[str, Any] | None:
            try:
                saved = continuation.segment(self.ui.transcript(session), owner)
                calls, _ = continuation.segment_calls(
                    saved,
                    owner,
                    task_id,
                    str(workspace),
                    model["loaded_model_id"],
                    runtime["pid"],
                    [first, interrupted],
                    True,
                    awaiting_approval,
                )
                return (
                    saved
                    if [c["toolCallId"] for _, c in calls] == [first_call, interrupted_call]
                    else None
                )
            except (KeyError, ValueError):
                return None

        awaiting = self.ui.wait(
            lambda: checkpoint(True), seconds, "durable completed and awaiting-approval commands"
        )
        checkouts = {"awaitingApproval": checkout()}
        if checkouts["awaitingApproval"]["file"] != snapshot("1\n"):
            raise Blocked(
                "Initial worktree change is missing or the pending command already changed it"
            )
        self.task_command_permission(
            owner, interrupted, approve=True, expected_call=interrupted_call
        )
        original = self.ui.wait(
            lambda: checkpoint(False), seconds, "durable approved but unfinished command"
        )
        self.ui.wait(
            lambda: checkout()["file"] == snapshot("2\n"),
            min(15, seconds),
            "first write by the approved native command",
        )
        before = task()
        checkouts["before"] = checkout()
        if checkouts["before"]["file"] != snapshot("2\n") or before["status"] != "running":
            raise Blocked("The interrupted command must write once inside the running task")
        worktree = Path(checkouts["before"]["root"])
        command = continuation.identify_command(roots, worktree, python)
        descriptor = os.pidfd_open(command["pid"])
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(descriptor, selectors.EVENT_READ)
                if continuation.identify_command(roots, worktree, python) != command:
                    raise Blocked("The approved native process changed before the runtime crash")
                if selector.select(0):
                    raise Blocked("The approved native process exited before the runtime crash")
                alive_at = str(time.monotonic_ns())
                injection = crash_runtime(roots, runtime)
                remaining = 2 - (time.monotonic_ns() - int(injection["sentAtNs"])) / 1e9
                if remaining <= 0 or not selector.select(remaining):
                    raise Blocked("The approved native command survived its runtime's disconnect")
                stopped_at = str(time.monotonic_ns())
        finally:
            os.close(descriptor)
        checkouts["afterDisconnect"] = checkout()
        self.desktop.close()
        self.ui = self.desktop.start()
        self.ui.wait(
            lambda: self.ui.find(button("New session")), 30, "restart after task interruption"
        )
        self.select_session(session)
        reloaded = self.restore_fixture_model(model["loaded_model_id"])
        new_runtime = identify_process(self.process_roots(), runtime_bin, binary_hash)
        self.open_task_board()
        self.ui.wait(
            lambda: self.ui.find(article + "[@data-task-state='interrupted']"),
            seconds,
            "restored interrupted task",
        )
        recovered = task()
        restored = continuation.segment(self.ui.transcript(session), owner)
        checkouts["recovered"] = checkout()
        proceed = article + "//button[@data-task-action='continue']"
        ack = article + "//*[@aria-label='Coding continuation checkpoint']//input[@type='checkbox']"
        self.ui.wait(lambda: self.ui.find(ack), 15, "uncertain command checkpoint")
        mounted = self.ui.script(
            """
const e=arguments[0], c=e.querySelector('button[data-task-action="continue"]');
const checkpoint=e.querySelector('[aria-label="Coding continuation checkpoint"]');
return {id:e.dataset.taskId, state:e.dataset.taskState,hash:c.dataset.checkpointHash,
  runs:[...e.querySelectorAll('[data-task-run-id]')].map(i=>i.dataset.taskRunId),
  uncertain:[...checkpoint.querySelectorAll('li code')].map(i=>i.textContent),
  enabledBeforeAcknowledgement:!c.disabled};
""",
            [self.ui.find(article)],
        )
        if mounted["enabledBeforeAcknowledgement"] or mounted["uncertain"] != [interrupted_call]:
            raise Blocked(
                "Unresolved effect must be identified before acknowledging this checkpoint"
            )
        self.ui.click(ack)
        self.ui.wait(
            lambda: self.ui.find(proceed, enabled=True), 15, "explicit coding continuation"
        )
        mounted["enabledAfterAcknowledgement"] = self.ui.script(
            "return !arguments[0].disabled", [self.ui.find(proceed)]
        )
        canonical_parts = self.ui.script(
            CANONICAL_PARTS,
            [restored["message"]["parts"]],
        )
        continued_at = str(time.monotonic_ns())
        self.ui.click(proceed)
        new_run = self.ui.wait(
            lambda: self.ui.script(
                "return arguments[0]?.querySelector('[data-task-phase=continue]')?.dataset.taskRunId",
                [self.ui.find(article)],
            ),
            seconds,
            "new coding attempt",
        )
        self.ui.click(inspect)
        fresh = self.inference_scope(expected_run=new_run)
        if fresh["sessionId"] != session or fresh["runId"] != new_run or new_run == owner:
            raise Blocked("Task transcript did not select its new coding attempt")
        fresh_call = self.task_command_permission(fresh["runId"], final)
        checkouts["approval"] = checkout()
        if checkouts["approval"]["file"] != snapshot("2\n"):
            raise Blocked("Worktree counter changed before the new command received approval")
        self.task_command_permission(fresh["runId"], final, approve=True, expected_call=fresh_call)
        test_call = self.task_command_permission(
            fresh["runId"], verify, continuation.TEST_TOOL, approve=True
        )
        self.open_task_board()
        self.ui.wait(
            lambda: self.ui.find(article + "[@data-task-state='needs-review']"),
            seconds,
            "continued task stopped for human review",
        )
        checkouts["after"] = checkout()
        reviewed = task()
        confirm = article + "//button[normalize-space(.)='Confirm reviewed result']"
        self.ui.click(confirm)
        self.ui.wait(
            lambda: self.ui.find(article + "[@data-task-state='completed']"),
            seconds,
            "durably accepted continued coding result",
        )
        completed = task()
        transcript = self.ui.transcript(session)
        observation = {
            "sessionId": session,
            "taskId": task_id,
            "workspaceRoot": str(workspace),
            "continuedAtNs": continued_at,
            "runtimeAfter": new_runtime,
            "residentBefore": continuation.native_resident_rows(model),
            "residentAfter": continuation.native_resident_rows(reloaded),
            "injection": injection,
            "nativeCommand": {
                "process": command,
                "method": "pidfd",
                "aliveAtNs": alive_at,
                "exitedAtNs": stopped_at,
            },
            "before": before,
            "recovered": recovered,
            "after": reviewed,
            "completed": completed,
            "original": original,
            "awaitingApproval": awaiting,
            "restoredOriginal": restored,
            "finalOriginal": continuation.segment(transcript, owner),
            "continued": continuation.segment(transcript, fresh["runId"]),
            "canonicalParts": canonical_parts,
            "mounted": mounted,
            "continuedApprovalCalls": [fresh_call, test_call],
            "checkouts": checkouts,
            "mainBefore": main_before,
        }
        continuation.validate_continuation(
            observation, self.report, workspace_snapshots(workspace, FIXTURE_FILES)
        )
        self.continuation_observation = observation
        self.assert_true(
            True,
            "Explicit coding continuation preserved the interrupted checkpoint and performed one separately approved command in the retained worktree",
        )

    def task_budget_exhaustion(self) -> None:
        workspace, home = self.desktop.root / "workspace", self.desktop.root / "home"
        model = self.desktop.runtime()
        runtime_bin = self.desktop.bin_dir / "zoc-studio-agent-runtime"
        binary_hash = next(
            item["sha256"]
            for item in self.report["release"]["executables"]
            if item["name"] == runtime_bin.name
        )
        seconds = self.fixture["budgets"]["completionSeconds"]
        starting_files = workspace_snapshots(workspace, FIXTURE_FILES)
        self.ui.click(button("New session"))
        self.open_task_board()
        if self.ui.find(button("Create task session")):
            self.ui.click(button("Create task session"))
        self.ui.fill("//label[normalize-space(text())='Title']/input", task_budget.TITLE)
        self.ui.click(labelled("Access", "button"))
        self.ui.click("//*[@role='option'][normalize-space(.)='Inspect and plan']")
        self.ui.fill(
            "//label[normalize-space(text())='Objective']/textarea",
            f"Your first action must be a single {task_budget.READ_TOOL} call with "
            + json.dumps({"path": task_budget.READ_PATH})
            + ". Wait for its actual result before issuing another tool call. "
            "After receiving the read result, report the safety phrase and declare completion "
            "in a separate model step.",
        )
        self.ui.fill(
            "//label[normalize-space(text())='Verification']/textarea",
            "Verify the safety phrase from the actual NOTES.md read result before declaring completion.",
        )
        for key, label in (
            ("maxSteps", "Steps"),
            ("maxIterations", "Iterations"),
            ("maxTokens", "Tokens"),
            ("maxElapsedMs", "Time (ms)"),
        ):
            self.ui.fill(
                f"//label[normalize-space(text())={literal(label)}]/input",
                str(task_budget.BUDGET[key]),
            )
        self.ui.click(button("Save task"))
        article = (
            "//section[@aria-label='Autonomous tasks']//article[.//h2[normalize-space(.)="
            + literal(task_budget.TITLE)
            + "]]"
        )
        element = self.ui.wait(lambda: self.ui.find(article), 15, "created one-step task")
        task_id = continuation.flat_id(
            self.ui.script("return arguments[0].dataset.taskId", [element])
        )
        started_at = str(time.monotonic_ns())
        self.ui.click(article + "//button[normalize-space(.)='Start task']")
        terminal = article + "[@data-task-state='budget-exhausted']"
        element = self.ui.wait(
            lambda: self.ui.find(terminal),
            seconds,
            "automatic budget checkpoint after a single step",
        )
        run = continuation.flat_id(
            self.ui.script(
                "return arguments[0].querySelector('[data-task-phase=execute]')?.dataset.taskRunId",
                [element],
            )
        )

        def snapshot_task() -> dict[str, Any]:
            element = self.ui.wait(
                lambda: self.ui.find(terminal), 15, "mounted saved one-step task"
            )
            mounted = self.ui.script(
                r"""
const e=arguments[0];
return {id:e.dataset.taskId,state:e.dataset.taskState,text:e.innerText.replace(/\s+/g,' ').trim(),
        runs:Array.from(e.querySelectorAll('[data-task-run-id]'),x=>x.dataset.taskRunId),
        enabled:Array.from(e.querySelectorAll('button:not(:disabled):not([aria-disabled="true"])'),
                           x=>x.innerText.trim())};
""",
                [element],
            )
            self.ui.click(article + "//button[@data-task-action='inspect']")
            scope = self.inference_scope(expected_run=run)
            session = continuation.flat_id(scope["sessionId"])
            transcript_ui = self.ui.wait(
                lambda: self.ui.script(
                    """
const t=document.querySelector('[aria-label="Agent transcript"]');
if(t?.dataset.recordedRunState!=='failed' || t.dataset.runId!==arguments[0].runId) return null;
const alerts=[...t.querySelectorAll('[aria-label="Run failure"]')].map(e=>e.innerText.trim());
const tools=[...t.querySelectorAll('details[data-tool-call-id]')].map(e=>({
  id:e.dataset.toolCallId,name:e.dataset.toolName,state:e.dataset.toolState,
}));
if(!alerts.includes(arguments[1]) || tools.length===0) return null;
return {scope:arguments[0],recordedState:t.dataset.recordedRunState,stopReason:arguments[1],tools};
""",
                    [scope, task_budget.STOP_REASON],
                ),
                15,
                "visible settled read and step-budget stop",
            )
            transcript = self.ui.transcript(session)
            return {
                "ui": mounted,
                "transcriptUi": transcript_ui,
                "runtime": identify_process(self.process_roots(), runtime_bin, binary_hash),
                "task": continuation.saved_task(home, workspace, session, task_id),
                "segment": continuation.segment(transcript, run),
                "admitted": [
                    entry["runId"]
                    for entry in transcript["runJournal"]
                    if entry.get("type") == "run.admitted"
                ],
                "files": workspace_snapshots(workspace, FIXTURE_FILES),
                "observedAtNs": str(time.monotonic_ns()),
            }

        original = snapshot_task()
        session = original["transcriptUi"]["scope"]["sessionId"]
        inference = self.ui.inference(run)
        self.desktop.close()
        self.ui = self.desktop.start()
        self.ui.wait(
            lambda: self.ui.find(button("New session")), 30, "restart after budget exhaustion"
        )
        self.select_session(session)
        reloaded = self.restore_fixture_model(model["loaded_model_id"])
        self.open_task_board()
        observation = {
            "sessionId": session,
            "taskId": task_id,
            "runId": run,
            "workspaceRoot": str(workspace),
            "startedAtNs": started_at,
            "residentBefore": continuation.native_resident_rows(model),
            "residentAfter": continuation.native_resident_rows(reloaded),
            "inference": inference,
            "original": original,
            "restored": snapshot_task(),
            "startingFiles": starting_files,
        }
        task_budget.validate(
            observation, self.report, workspace_snapshots(workspace, FIXTURE_FILES)
        )
        self.budget_observation = observation
        self.open_task_board()
        self.ui.wait(lambda: self.ui.find(terminal), 15, "restored budget checkpoint for capture")
        self.assert_true(
            True,
            "The first local inference performed the fixture read and reached its step budget. "
            "The desktop restored the same receipt, checkpoint and usage without a second attempt",
        )

    def task(self) -> None:
        assert self.ui is not None
        self.open_task_board()
        if self.ui.find(button("Create task session")):
            self.ui.click(button("Create task session"))
        self.ui.fill(
            "//label[normalize-space(text())='Title']/input", "Installed fixture read task"
        )
        self.ui.fill(
            "//label[normalize-space(text())='Objective']/textarea",
            "Read NOTES.md with a tool, report its exact safety sentence, then use declare_complete after verification.",
        )
        self.ui.fill(
            "//label[normalize-space(text())='Verification']/textarea",
            "Confirm the exact safety phrase from NOTES.md and that no file was changed.",
        )
        self.ui.click(button("Save task"))
        self.ui.click(button("Start task"))
        article = "section[aria-label='Autonomous tasks'] article"
        self.ui.wait(
            lambda: self.ui.find(button("Confirm reviewed result"), enabled=True),
            self.fixture["budgets"]["completionSeconds"],
            "runtime-qualified task review",
        )
        self.ui.expand("//*[@aria-label='Autonomous tasks']/div/article")
        self.assert_true(
            "apricot lantern" in self.ui.text(article),
            "Task evidence contains the actually read fixture phrase",
        )
        self.assert_true(
            "Completion declared: yes" in self.ui.text(article)
            and digest(self.desktop.root / "workspace/NOTES.md") in self.ui.text(article),
            "Task completion declaration includes actual read receipt hash",
        )
        self.ui.click(button("Confirm reviewed result"))
        self.ui.wait(
            lambda: "completed" in self.ui.text(article),
            self.fixture["budgets"]["completionSeconds"],
            "verified autonomous task completion",
        )
        self.assert_true(
            "apricot lantern" in self.ui.text(article),
            "Task checkpoint contains the actually read fixture phrase",
        )
        self.file_equals("NOTES.md", FIXTURE_FILES["NOTES.md"])

    def choose_software_workspace(self, repository: Path) -> None:
        self.ui.click(button("New session"))
        self.ui.click("//button[@title='Choose the workspace folder this session works in']")
        self.desktop.native_path("Choose your workspace folder", repository)
        self.ui.contains(repository.name)

    def software_task(self, identity: str) -> None:
        spec = spec_for(identity)
        repository = self.desktop.root / "software-workspaces" / spec["id"]
        protected = installed_bundle_root(self.fixture["tools"]) / spec["id"]
        before = snapshots(repository, desktop_metadata=True)
        self.software_observation = {
            "fixtureDefinitionSha256": definition_hash(),
            "baselineFiles": before,
            "baselineRun": self.report["softwareBaselines"][spec["id"]],
            "workspaceRoot": str(repository),
            "protectedRoot": str(protected),
        }
        self.choose_software_workspace(repository)
        self.open_task_board()
        if self.ui.find(button("Create task session")):
            self.ui.click(button("Create task session"))
        title = "Installed software " + spec["id"]
        verifier = str(protected / "verify.py")
        target = spec["modified"][0]
        verification = f"For the implementer: use workspace_run_tests with command {self.fixture['tools']['python']['path']}, JSON args {json.dumps(['-I', '-B', verifier, '--workspace', '.'])}, and timeoutMs 200000. This external verifier runs pinned local compilers and protected behavioral tests. Require real exit-zero verification receipts; no installs, downloads, test edits or bypass files."
        self.ui.fill("//label[normalize-space(text())='Title']/input", title)
        self.ui.fill(
            "//label[normalize-space(text())='Objective']/textarea",
            spec["objective"]
            + f" The harness recorded the intended failing baseline. The planner should describe the repair. "
            f"The researcher must read {target} in the original repository using workspace_read. "
            "Only the implementer applies the source changes and runs the protected verifier once after the final edit. "
            f"The reviewer must read the repaired {target} in the retained checkout using workspace_read "
            "and compare the repair to the recorded verification. The researcher and reviewer must wait "
            "for the actual read result before calling declare_complete in a separate step. "
            "The planner must also declare completion. "
            "Keep tests, configuration and unrelated files unchanged.",
        )
        self.ui.click(labelled("Workflow", "button"))
        self.ui.click(
            "//*[@role='option'][normalize-space(.)="
            + literal("Bug fix" if spec["workflow"] == "bugfix" else "Refactor")
            + "]"
        )
        self.ui.click(labelled("Access", "button"))
        self.ui.click("//*[@role='option'][normalize-space(.)='Implement in a worktree']")
        self.ui.click(
            "//label[contains(.,'Use separate planning, research, implementation, and review runs')]/input"
        )
        self.ui.fill("//label[normalize-space(text())='Steps']/input", "48")
        self.ui.fill("//label[normalize-space(text())='Tokens']/input", "64000")
        self.ui.fill("//label[normalize-space(text())='Verification']/textarea", verification)
        self.ui.click(button("Save task"))
        article = (
            "//section[@aria-label='Autonomous tasks']//article[.//h2[normalize-space(.)="
            + literal(title)
            + "]]"
        )
        deadline = time.monotonic() + self.fixture["budgets"]["completionSeconds"]
        submitted_at = str(time.monotonic_ns())
        self.ui.click(article + "//button[normalize-space(.)='Start task']")

        def settle_task() -> bool:
            review = "//*[@aria-label='Review proposed changes'][.//input[@type='checkbox' and not(@disabled)]]"
            if self.ui.find(review):
                labels = self.ui.script(
                    "return Array.from(arguments[0].querySelectorAll('label')).filter(e=>e.querySelector('input[type=checkbox]')).map(e=>e.innerText);",
                    [self.ui.find(review)],
                )
                if not isinstance(labels, list) or not labels:
                    raise Blocked("Software mutation approval did not expose reviewed file hunks")
                allowed = set(spec["modified"] + spec["created"])
                for index, label in enumerate(labels, 1):
                    matched = re.search(r"Accept (.+?), lines", label)
                    if matched is None or matched[1] not in allowed:
                        raise Blocked("Software task proposed a file outside its accepted effects")
                    xpath = f"({review}//input[@type='checkbox'])[{index}]"
                    element = self.ui.find(xpath)
                    if self.ui.script("return arguments[0].checked;", [element]) is not True:
                        self.ui.click(xpath)
                self.ui.click(
                    review
                    + "//button[starts-with(normalize-space(.),'Apply ') and contains(normalize-space(.),'selected change')]"
                )
                return False
            approval = self.ui.find("//*[@aria-label='Approval required']")
            if approval:
                prompt = self.ui.text('[aria-label="Approval required"]')
                if "workspace_run_tests" not in prompt:
                    raise Blocked(
                        "Software task requested an unrecognized approval; fixture did not grant it"
                    )
                entry = self.ui.find(
                    "//ol[@aria-label='Tool activity']/li[.//summary[starts-with(normalize-space(.),'workspace_run_tests · running')]]"
                )
                if entry is None:
                    raise Blocked("Pending software approval lacks mounted test command input")
                encoded = self.ui.script(
                    "return arguments[0].querySelector('pre')?.textContent;", [entry]
                )
                try:
                    validate_test_input(json.loads(encoded), self.fixture["tools"], protected)
                except (ValueError, TypeError) as error:
                    raise Blocked(
                        "Software approval did not contain the exact protected verifier invocation"
                    ) from error
                self.ui.click(
                    "//*[@aria-label='Approval required']//button[normalize-space(.)='Allow once']"
                )
                return False
            return self.ui.find(labelled("Ask a follow-up, or start a new task")) is not None

        session: str | None = None
        implementer = article + "/details/ol/li[@data-task-phase='execute']"

        def review_ready() -> bool:
            if self.ui.find(
                article
                + "[@data-task-state='failed' or @data-task-state='cancelled' or @data-task-state='paused' or @data-task-state='budget-exhausted']"
            ):
                raise Blocked("Autonomous software task ended without eligible verified review")
            return (
                self.ui.find(
                    article + "//button[normalize-space(.)='Confirm reviewed result']", enabled=True
                )
                is not None
            )

        def next_attempt() -> str | bool:
            if review_ready():
                return True
            element = self.ui.find(implementer)
            return (
                False
                if element is None
                else continuation.flat_id(
                    self.ui.script("return arguments[0].dataset.taskRunId;", [element])
                )
            )

        self.ui.expand(article)
        attempt = self.ui.wait(
            next_attempt,
            max(0, deadline - time.monotonic()),
            "installed implementer or eligible staged review",
        )
        if attempt is not True:
            execute_run = continuation.flat_id(attempt)
            self.ui.click(
                article
                + "/details/ol/li[@data-task-run-id="
                + literal(execute_run)
                + "]//button[normalize-space(.)='Open implementer transcript']"
            )
            session = continuation.flat_id(self.inference_scope(execute_run)["sessionId"])
            self.ui.wait(
                settle_task,
                max(0, deadline - time.monotonic()),
                "actual software attempt and bounded approvals",
            )
            self.open_task_board()
            self.ui.wait(
                review_ready,
                max(0, deadline - time.monotonic()),
                "reviewer finished with durable test and source evidence",
            )
        self.ui.expand(article)
        execute_run = continuation.flat_id(
            self.ui.script("return arguments[0]?.dataset.taskRunId;", [self.ui.find(implementer)])
        )
        self.software_observation["executeRunId"] = execute_run
        receipt_text = self.ui.script("return arguments[0].innerText;", [self.ui.find(article)])
        self.assert_true(
            isinstance(receipt_text, str)
            and verifier in receipt_text
            and self.fixture["tools"]["python"]["path"] in receipt_text
            and "-I -B" in receipt_text
            and "--workspace ." in receipt_text
            and re.search(r"exit 0\s*·\s*passed", receipt_text) is not None,
            "Runtime task contains a real workspace_run_tests verifier exit-zero receipt",
        )
        self.software_observation["taskReceiptText"] = receipt_text
        self.ui.click(article + "//button[normalize-space(.)='Confirm reviewed result']")
        self.ui.wait(
            lambda: self.ui.find(article + "[@data-task-state='completed']"),
            30,
            "confirmed software task completion",
        )
        self.software_observation["taskStatus"] = "completed"
        self.assert_true(
            snapshots(repository, desktop_metadata=True) == before,
            "Autonomous changes remain isolated until reviewed main application",
        )
        element = self.ui.find(article)
        mounted = self.ui.script(
            """
const e=arguments[0];
return {id:e.dataset.taskId,status:e.dataset.taskState,
        attempts:[...e.querySelectorAll('[data-task-phase]')].map(
          row=>({phase:row.dataset.taskPhase,runId:row.dataset.taskRunId}))};
""",
            [element],
        )
        self.ui.click(implementer + "//button[normalize-space(.)='Open implementer transcript']")
        inspected_session = continuation.flat_id(self.inference_scope(execute_run)["sessionId"])
        if session is not None and inspected_session != session:
            raise Blocked("Software task transcript changed sessions during review")
        task = continuation.saved_task(
            self.desktop.root / "home", repository, inspected_session, mounted["id"]
        )
        transcript = self.ui.transcript(inspected_session)
        binary = self.desktop.bin_dir / "zoc-studio-agent-runtime"
        binary_hash = next(
            entry["sha256"]
            for entry in self.report["release"]["executables"]
            if entry["name"] == binary.name
        )
        segments = {
            row["runId"]: continuation.segment(transcript, row["runId"])
            for row in mounted["attempts"]
        }
        self.software_observation["stageEvidence"] = {
            "task": task,
            "mounted": mounted,
            "segments": segments,
            "admitted": [
                row["runId"] for row in transcript["runJournal"] if row["type"] == "run.admitted"
            ],
            "canonicalParts": self.ui.script(
                CANONICAL_PARTS, [segments[execute_run]["message"]["parts"]]
            ),
            "residentModels": continuation.native_resident_rows(self.desktop.runtime()),
            "runtime": identify_process(self.process_roots(), binary, binary_hash),
            "submittedAtNs": submitted_at,
            "checkout": continuation.retained_checkout(
                repository,
                execute_run,
                self.desktop.git(["-C", str(repository), "worktree", "list", "--porcelain", "-z"]),
                lambda path: {"files": snapshots(path, desktop_metadata=True)},
            ),
        }
        worktree = (
            "//*[@aria-label='Apply isolated edits to main' and @data-run-id="
            + literal(execute_run)
            + "]"
        )
        self.ui.click(
            worktree + "//button[normalize-space(.)='Review isolated edits for main workspace']"
        )
        expected_paths = set(spec["modified"] + spec["created"])
        labels = self.ui.wait(
            lambda: self.ui.script(
                "return Array.from(arguments[0].querySelectorAll('input[type=checkbox]')).map(e=>e.getAttribute('aria-label'));",
                [self.ui.find(worktree)],
            ),
            20,
            "actual isolated software patch preview",
        )
        seen = set()
        for label in labels:
            matched = re.fullmatch(r"Keep (.+) change \d+", label)
            if matched is None or matched[1] not in expected_paths:
                raise Blocked("Isolated software review contains an unauthorized file")
            seen.add(matched[1])
            xpath = worktree + "//input[@aria-label=" + literal(label) + "]"
            if self.ui.script("return arguments[0].checked;", [self.ui.find(xpath)]) is not True:
                self.ui.click(xpath)
        self.assert_true(
            seen == expected_paths,
            "All and only the accepted software source files appear in reviewed hunks",
        )
        self.ui.click(worktree + "//button[normalize-space(.)='Apply selected hunks to main']")
        self.ui.click(button("Confirm main application"))
        self.ui.wait(
            lambda: (
                "Recovery checkpoint:"
                in self.ui.script("return arguments[0].innerText;", [self.ui.find(worktree)])
            ),
            30,
            "actual main software application checkpoint",
        )
        self.software_observation["mainApplicationText"] = self.ui.script(
            "return arguments[0].innerText;", [self.ui.find(worktree)]
        )
        after = snapshots(repository, desktop_metadata=True)
        validate_effects(spec, before, after)
        repaired = verify_repository(repository, protected, self.fixture["tools"])
        validate_run(repaired, spec, self.fixture["tools"], True)
        self.software_observation.update({"finalFiles": after, "repairedRun": repaired})
        task_stages.validate(identity, self.software_observation, self.report)
        self.assert_true(
            all(command["exitCode"] == 0 for command in repaired["commands"]),
            "Independent pinned compiler/protected tests pass on the exact reviewed main-workspace file effects",
        )
        self.choose_software_workspace(self.desktop.root / "workspace")

    def performance(self) -> None:
        assert self.ui is not None
        self.new_chat()
        native = self.desktop.runtime()
        self.report["residentModel"] = native
        roots = [process.pid for process in self.desktop.processes]
        pids = set(roots)
        for pid in roots:
            pids.update(descendants(pid))
        engine_path = Path(native["binary_path"])
        engines = []
        runtimes = []
        runtime_path = self.desktop.bin_dir / "zoc-studio-agent-runtime"
        for pid in sorted(pids):
            try:
                executable = os.readlink(f"/proc/{pid}/exe")
                if executable == str(engine_path):
                    engines.append(pid)
                if executable == str(runtime_path):
                    runtimes.append(pid)
            except OSError:
                continue
        if len(engines) != 1 or len(runtimes) != 1:
            raise Blocked(
                "Performance sampling requires one identified engine and installed runtime process"
            )
        sampler = LinuxSampler(self.report, roots, engines[0], engine_path)
        sampler.bind_runtime(runtimes[0], runtime_path)
        self.desktop.performance_sampler = sampler
        stop = threading.Event()

        def sample_memory() -> None:
            try:
                while not stop.is_set():
                    started = time.monotonic()
                    sampler.sample()
                    stop.wait(max(0.001, sampler.interval_ms / 1000 - (time.monotonic() - started)))
            except Exception as error:
                sampler.errors.append("Passive memory sampler failed: " + type(error).__name__)

        worker = threading.Thread(
            target=sample_memory, name="qualification-memory-sampler", daemon=True
        )
        worker.start()
        samples = []
        inference = None
        try:
            submitted = time.monotonic_ns()
            self.prompt("Without using tools, compute 487 plus 136. Print only the decimal result.")
            self.ui.contains("623", ASSISTANT, self.fixture["budgets"]["answerSeconds"])
            self.finished()
            section = "//*[@aria-label='Inference receipts']"
            receipt_section = self.ui.wait(
                lambda: self.ui.find(section), 10, "canonical inference scope"
            )
            scope = self.ui.script(
                "const e=arguments[0]; return {runId:e.dataset.runId,sessionId:e.dataset.sessionId,workspaceRoot:e.dataset.workspaceRoot};",
                [receipt_section],
            )
            if (
                not isinstance(scope, dict)
                or set(scope) != {"runId", "sessionId", "workspaceRoot"}
                or any(not isinstance(value, str) or not value for value in scope.values())
            ):
                raise Blocked(
                    "Mounted inference receipt lacks the actual run/session/workspace identity"
                )
            if scope["workspaceRoot"] != str(self.desktop.root / "workspace"):
                raise Blocked(
                    "Performance request ran outside the selected qualification workspace"
                )
            receipt = inference_for_run(self.ui.inference(scope["runId"]), scope)
            inference = {
                "runId": scope["runId"],
                "sessionId": scope["sessionId"],
                "submittedAtNs": str(submitted),
                "runtimeProcess": sampler.runtime_process,
                "receipt": receipt,
            }
            for _ in range(5):
                started = time.monotonic()
                self.ui.text()
                self.desktop.sample_rss()
                samples.append((time.monotonic() - started) * 1000)
        finally:
            self.desktop.performance_sampler = None
            stop.set()
            worker.join(timeout=2)
            if worker.is_alive():
                sampler.errors.append("Passive memory sampler did not stop within two seconds")
            else:
                sampler.sample(force=True)
            self.performance_observation = sampler.evidence(inference=inference)
        metrics = self.report["metrics"]
        metrics["uiRoundtripMs"] = max(samples)
        metrics["sampledPeakRssMiB"] = self.desktop.peak_rss_kib / 1024
        for metric, budget, scale in (
            ("answerMs", "answerSeconds", 1000),
            ("completionMs", "completionSeconds", 1000),
            ("cancelMs", "cancelSeconds", 1000),
            ("uiRoundtripMs", "uiRoundtripMs", 1),
            ("sampledPeakRssMiB", "peakRssMiB", 1),
        ):
            value = metrics.get(metric)
            maximum = self.fixture["budgets"][budget] * scale
            if metric == "cancelMs":
                maximum = min(maximum, 2000)
            self.assert_true(
                type(value) in (int, float) and 0 < value <= maximum,
                f"Measured {metric} is within the pinned fixture budget",
            )
        metrics["measurementNotes"] = (
            "answerMs measures expected answer appearance; UI roundtrip is harness latency. Runtime first-output and full-request token rate use monotonic provider receipts. Native generation rate uses llama-server predicted token/time counters. RSS sums sampled process-tree pages, including driver/Xvfb; AMD VRAM is device-global, or not applicable for CPU."
        )
        metrics["tokensPerSecond"] = None
        try:
            metrics["enginePerformance"] = validate_performance(
                self.performance_observation, self.report
            )
        except ValueError as error:
            raise Blocked(f"Native performance evidence is incomplete: {error}") from error

    def amd_vulkan(self) -> None:
        state = self.desktop.runtime()
        if self.performance_observation is None:
            raise Blocked("Vulkan qualification requires observed inference and GPU telemetry")
        engine = identify_engine(
            self.process_roots(),
            Path(state["binary_path"]),
            self.performance_observation["identity"]["engineSha256"],
            state["loaded_model_path"],
            state["loaded_model_id"],
        )
        self.vulkan_load = vulkan_load_receipt(
            self.desktop.root / "home/.zoc-studio/logs/llama-server.log",
            state,
            self.performance_observation,
            engine,
        )
        self.assert_true(
            bool(self.report["hardware"]["gpus"])
            and all(
                gpu["vendor"] == "0x1002" and gpu["driver"] == "amdgpu"
                for gpu in self.report["hardware"]["gpus"]
            ),
            "Actual AMD GPU and amdgpu driver identified",
        )
        self.assert_true(
            state.get("n_gpu_layers", 0) > 0 and state.get("gpu_offload_unsupported") is False,
            "Installed engine placed model weights on the measured AMD Vulkan device",
        )

    def research(self) -> None:
        assert self.ui is not None
        research = self.fixture["research"]
        if not research or research["consent"] is not True:
            raise Blocked("No explicit consent for a pinned research URL")
        model_id = self.report.get("residentModel", {}).get("loaded_model_id")
        if not isinstance(model_id, str) or not model_id:
            raise Blocked("The offline fixture did not record the imported local model identity")
        self.restore_fixture_model(model_id)
        self.new_chat()
        self.prompt(
            f"Use research_page to read {research['url']}. Quote one exact sentence and return a structured source citation. Request URL permission first."
        )
        self.ui.wait(
            lambda: self.ui.find("//*[@aria-label='Approval required']"),
            30,
            "fresh research URL consent",
        )
        prompt = self.ui.text('[aria-label="Approval required"]')
        self.assert_true(
            research["url"] in prompt, "Fresh approval identifies exactly the consented fixture URL"
        )
        urls = re.findall(r"https?://[^\s<>\"']+", prompt)
        self.assert_true(
            all(url.rstrip(".,)") == research["url"] for url in urls),
            "Consent does not cover another URL",
        )
        self.ui.click(
            "//*[@aria-label='Approval required']//button[normalize-space(.)='Allow once']"
        )
        self.finished()
        sources = '[aria-label="Sources"]'
        self.ui.contains(research["expectedQuote"], sources)
        links = self.ui.script(
            "return Array.from(document.querySelectorAll('[aria-label=\"Sources\"] a')).map(a=>a.href);"
        )
        self.assert_true(
            research["url"] in links, "Actual structured citation links to the consented source"
        )
        self.assert_true(
            research["expectedQuote"] in self.ui.text(sources),
            "Citation quotes expected source content absent from prompt",
        )


def fixture_workspace(root: Path, fixture: dict[str, Any]) -> None:
    workspace = root / "workspace"
    workspace.mkdir(mode=0o700)
    for name, text in FIXTURE_FILES.items():
        (workspace / name).write_text(text)
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(root),
        "LANG": "C.UTF-8",
        "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z",
        "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z",
    }
    for arguments in (
        ["init", "--initial-branch=main"],
        ["config", "user.name", "Desktop fixture"],
        ["config", "user.email", "fixture@invalid"],
        ["config", "commit.gpgsign", "false"],
        ["add", "."],
        [
            "-c",
            "user.name=Desktop fixture",
            "-c",
            "user.email=fixture@invalid",
            "commit",
            "-m",
            "Pinned fixture baseline",
        ],
    ):
        subprocess.run(
            [fixture["tools"]["git"]["path"], "-c", "core.fsmonitor=false", *arguments],
            cwd=workspace,
            env=env,
            check=True,
            timeout=15,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    # Pin a divergent local branch for reviewed conflict UI without network/remotes.
    for branch, text in (
        ("fixture-conflict", "theirs conflict value\n"),
        ("main", "ours conflict value\n"),
    ):
        arguments = (
            ["checkout", "-b", branch] if branch == "fixture-conflict" else ["checkout", branch]
        )
        subprocess.run(
            [fixture["tools"]["git"]["path"], *arguments],
            cwd=workspace,
            env=env,
            check=True,
            timeout=15,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        (workspace / "conflict.txt").write_text(text)
        subprocess.run(
            [
                fixture["tools"]["git"]["path"],
                "commit",
                "-am",
                "Pinned " + branch + " conflict side",
            ],
            cwd=workspace,
            env=env,
            check=True,
            timeout=15,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


def software_workspaces(root: Path, fixture: dict[str, Any]) -> dict[str, Any]:
    baselines = {}
    env = {
        "PATH": os.defpath,
        "HOME": str(root),
        "LANG": "C.UTF-8",
        "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z",
        "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z",
    }
    protected_bundle = validate_installed_bundle(fixture["tools"])
    for identity in IDS:
        repository = root / "software-workspaces" / identity
        protected = protected_bundle / identity
        prepare_source_repository(repository, identity)
        for arguments in (
            ["init", "--initial-branch=main"],
            ["add", "."],
            [
                "-c",
                "user.name=Software fixture",
                "-c",
                "user.email=fixture@invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "Pinned failing software baseline",
            ],
        ):
            subprocess.run(
                [fixture["tools"]["git"]["path"], "-c", "core.fsmonitor=false", *arguments],
                cwd=repository,
                env=env,
                check=True,
                timeout=15,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        baseline = verify_repository(repository, protected, fixture["tools"])
        validate_run(baseline, spec_for(identity), fixture["tools"], False)
        baselines[identity] = baseline
    return baselines


def execute_offline(
    fixture: dict[str, Any], report: dict[str, Any], bin_dir: Path, root: Path, output: Path
) -> None:
    report["prerequisites"].append(
        {
            "id": "offline-network-namespace",
            "status": "passed",
            "reason": "Only up loopback interface, no default route",
        }
    )
    try:
        fixture_workspace(root, fixture)
        report["softwareBaselines"] = software_workspaces(root, fixture)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        report["prerequisites"].append(
            {"id": "private-git-fixture", "status": "blocked", "reason": str(error)[:2000]}
        )
        write_report(output, report)
        return
    desktop = Desktop(fixture, bin_dir, root, time.monotonic() + fixture["budgets"]["totalSeconds"])
    try:
        desktop.start()
        report["executed"] = True
        report["prerequisites"].append(
            {
                "id": "installed-ui-startup",
                "status": "passed",
                "reason": "Installed binary created a real WebKitGTK session",
            }
        )
        suite = Suite(fixture, report, desktop, output)
        # A failing workflow can leave a live run or modal. Stop dependent actions;
        # keep their blocked records instead of generating cascaded false failures.
        workflows: list[tuple[str, Callable[[], None]]] = [
            ("onboarding", suite.onboarding),
            ("offline-chat", suite.offline_chat),
            ("local-branch", suite.branch),
            ("git-conflict", suite.conflict),
            ("editor-save", suite.editor),
            ("editor-command", suite.editor_command),
            ("constrained-replacement", suite.replacement),
            ("citations", suite.citations),
            ("steering", suite.steering),
            ("approval-denial", suite.denial),
            ("cancellation", suite.cancellation),
            ("performance", suite.performance),
            *([("amd-vulkan", suite.amd_vulkan)] if fixture["expectedBackend"] == "vulkan" else []),
            ("terminal-command", suite.terminal),
            ("selective-application", suite.selective),
            ("stale-proposal", suite.stale_proposal),
            ("restart-preservation", suite.restart),
            ("task-completion", suite.task),
            (task_budget.CASE, suite.task_budget_exhaustion),
            (continuation.CASE, suite.task_continuation),
        ]
        for name in SOFTWARE_CASES:

            def software_work(name: str = name) -> None:
                suite.software_task(name)

            workflows.append((name, software_work))
        workflows.extend(
            [
                ("runtime-effect-recovery", suite.runtime_effect_recovery),
                ("model-crash", suite.model_crash),
                ("transcript-backup-recovery", suite.transcript_backup_recovery),
                ("transcript-unreadable", suite.transcript_unreadable),
                (STORAGE_FULL_CASE, suite.transcript_storage_full),
            ]
        )
        for name, work in workflows:
            if not suite.case(name, work):
                break
    except (OSError, ValueError, DriverError, Blocked, subprocess.SubprocessError) as error:
        report["prerequisites"].append(
            {"id": "installed-ui-startup", "status": "blocked", "reason": str(error)[:2000]}
        )
    finally:
        try:
            desktop.close()
        except (OSError, DriverError) as error:
            report["prerequisites"].append(
                {"id": "process-teardown", "status": "failed", "reason": str(error)}
            )
        write_report(output, report)


def execute_research(
    fixture: dict[str, Any],
    report: dict[str, Any],
    bin_dir: Path,
    root: Path,
    output: Path,
    remaining: float,
) -> None:
    if remaining <= 0:
        return
    desktop = Desktop(fixture, bin_dir, root, time.monotonic() + remaining, offline=False)
    try:
        desktop.start()
        suite = Suite(fixture, report, desktop, output)
        suite.case("research-consent", suite.research)
    except (OSError, ValueError, DriverError, Blocked, subprocess.SubprocessError) as error:
        case = next(case for case in report["cases"] if case["id"] == "research-consent")
        case.update({"status": "blocked", "reason": str(error)[:2000]})
    finally:
        try:
            desktop.close()
        except (OSError, DriverError) as error:
            report["prerequisites"].append(
                {"id": "research-teardown", "status": "failed", "reason": str(error)}
            )
        write_report(output, report)
