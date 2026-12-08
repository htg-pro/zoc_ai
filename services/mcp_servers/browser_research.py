"""Isolated, read-only Chromium research MCP worker.

Only the DNS-pinned HTTP client accesses approved public HTTPS origins. Chromium
renders a structural, resource-free copy in a fresh profile, with page scripts
and browser network disabled. Dynamic/authenticated browsing is unsupported.
Neither tool inputs nor webpage content can mint consent or execute code.
"""

from __future__ import annotations

import contextlib
import html
import json
import os
import re
import select
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urljoin, urlsplit

import httpx
from zocai_gateway.net_guard import MAX_RESPONSE_BYTES, OFFLINE_ERROR, offline_mode_enabled

from ._chromium_pipe import trusted_chromium
from ._mcp import Server, error_result
from ._research_grants import KEY_ENV, GrantVerifier, OriginConsent, ResearchDenied, canonical_url
from .docs import RetrievalDenied, _DeadlineTransport, _remaining, _validate_target

_FETCH_SECONDS = 10.0
_RENDER_SECONDS = 15.0
_MAX_REDIRECTS = 5
_MAX_EXCERPT_CHARS = 1200
_MAX_TEXT_CHARS = 32_000
_MAX_PROTOCOL_BYTES = 2 * 1024 * 1024
_TEXT_EXPRESSION = (
    "({title: document.title, text: (document.body?.innerText ?? '').slice(0, 32000)})"
)
_SPACE = re.compile(r"\s+")


@dataclass(frozen=True)
class FetchedPage:
    url: str
    body: str


class Renderer(Protocol):
    def render(self, content: str) -> tuple[str, str]: ...


def fetch_page(url: str, consent: OriginConsent) -> FetchedPage:
    """Fetch only approved main documents, with a shared total redirect deadline."""
    deadline = time.monotonic() + _FETCH_SECONDS
    with httpx.Client(
        transport=_DeadlineTransport(deadline),
        trust_env=False,
        timeout=_FETCH_SECONDS,
        follow_redirects=False,
    ) as client:
        for hop in range(_MAX_REDIRECTS + 1):
            if offline_mode_enabled():
                raise ResearchDenied("offline", OFFLINE_ERROR)
            normalized, origin = canonical_url(url)
            if origin != consent.origin:
                raise ResearchDenied(
                    "approval_required",
                    "A redirected origin needs separate research consent.",
                    url=normalized,
                )
            if time.time() >= consent.expires_at:
                raise ResearchDenied(
                    "approval_required", "Research consent expired.", url=normalized
                )
            hostname = urlsplit(normalized).hostname or ""
            # This helper bounds DNS and pins a validated public IP while the
            # original hostname remains the TLS SNI and Host header.
            pinned, hostname = _validate_target(normalized, (hostname,), deadline)
            # A public page cannot establish browser/session credentials for a
            # later redirect or request. Research is always unauthenticated.
            client.cookies.clear()
            with client.stream(
                "GET",
                pinned,
                headers={
                    "Host": hostname,
                    "Accept": "text/html,text/plain;q=0.9",
                    "Accept-Encoding": "identity",
                    "User-Agent": "Zoc-Research/1.0",
                },
                extensions={"sni_hostname": hostname},
                follow_redirects=False,
                timeout=_remaining(deadline),
            ) as response:
                if response.status_code in {301, 302, 303, 307, 308}:
                    location = response.headers.get("location")
                    if not location or hop == _MAX_REDIRECTS:
                        raise ResearchDenied(
                            "redirect_denied", "Invalid or excessive research redirects."
                        )
                    url = urljoin(normalized, location)
                    continue
                response.raise_for_status()
                content_type = (
                    response.headers.get("content-type", "").split(";", 1)[0].lower().strip()
                )
                if content_type not in {"text/html", "application/xhtml+xml", "text/plain"}:
                    raise ResearchDenied(
                        "unsupported_content", "Research supports HTML and plain text pages."
                    )
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise ResearchDenied(
                        "unsupported_encoding", "Compressed research responses are refused."
                    )
                length = response.headers.get("content-length", "")
                if length.isdigit() and int(length) > MAX_RESPONSE_BYTES:
                    raise ResearchDenied("response_too_large", "Research response exceeds 1 MiB.")
                body = bytearray()
                for chunk in response.iter_raw():
                    _remaining(deadline)
                    if offline_mode_enabled():
                        raise ResearchDenied("offline", OFFLINE_ERROR)
                    if len(body) + len(chunk) > MAX_RESPONSE_BYTES:
                        raise ResearchDenied(
                            "response_too_large", "Research response exceeds 1 MiB."
                        )
                    body.extend(chunk)
                decoded = httpx.Response(200, headers=response.headers, content=bytes(body)).text
                if content_type == "text/plain":
                    decoded = "<pre>" + html.escape(decoded) + "</pre>"
                return FetchedPage(normalized, decoded)
    raise ResearchDenied("redirect_denied", "Too many research redirects.")


class _StructuralHtml(HTMLParser):
    """Discard active content and every original attribute, URL and CSS rule."""

    _tags = frozenset(
        {
            "title",
            "main",
            "article",
            "section",
            "div",
            "span",
            "p",
            "br",
            "hr",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "ul",
            "ol",
            "li",
            "blockquote",
            "pre",
            "code",
            "b",
            "strong",
            "em",
            "i",
            "table",
            "thead",
            "tbody",
            "tr",
            "td",
            "th",
            "dl",
            "dt",
            "dd",
        }
    )
    _drop = frozenset(
        {
            "script",
            "style",
            "iframe",
            "object",
            "embed",
            "template",
            "noscript",
            "svg",
            "math",
            "form",
            "button",
            "textarea",
            "select",
            "audio",
            "video",
        }
    )

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._blocked: list[str] = []
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._drop:
            self._blocked.append(tag)
        elif not self._blocked and tag in self._tags:
            self.parts.append("<" + tag + ">")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if not self._blocked and tag in self._tags:
            self.parts.append("<" + tag + ">")

    def handle_endtag(self, tag: str) -> None:
        if self._blocked:
            if tag in self._blocked:
                while self._blocked:
                    if self._blocked.pop() == tag:
                        break
        elif tag in self._tags and tag not in {"br", "hr"}:
            self.parts.append("</" + tag + ">")

    def handle_data(self, data: str) -> None:
        if not self._blocked:
            self.parts.append(html.escape(data))


def structural_html(raw: str) -> str:
    if len(raw.encode("utf-8")) > MAX_RESPONSE_BYTES:
        raise ResearchDenied("response_too_large", "Research response exceeds 1 MiB.")
    parser = _StructuralHtml()
    parser.feed(raw)
    parser.close()
    document = (
        '<!doctype html><html><head><meta charset="utf-8">'
        '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; '
        "script-src &#39;none&#39;; connect-src &#39;none&#39;; form-action &#39;none&#39;; "
        'base-uri &#39;none&#39;; frame-src &#39;none&#39;"></head><body>'
        + "".join(parser.parts)
        + "</body></html>"
    )
    if len(document.encode("utf-8")) > _MAX_PROTOCOL_BYTES // 2:
        raise ResearchDenied(
            "response_too_large", "Sanitized research page exceeds the renderer limit."
        )
    return document


class _PipeProtocol:
    def __init__(self, incoming: int, outgoing: int, deadline: float) -> None:
        self._incoming, self._outgoing = incoming, outgoing
        self._deadline = deadline
        self._buffer = bytearray()
        self._seq = 0
        os.set_blocking(incoming, False)
        os.set_blocking(outgoing, False)

    def call(
        self, method: str, params: Mapping[str, object], session: str | None = None
    ) -> dict[str, Any]:
        self._seq += 1
        request: dict[str, object] = {"id": self._seq, "method": method, "params": dict(params)}
        if session is not None:
            request["sessionId"] = session
        data = json.dumps(request, separators=(",", ":")).encode("utf-8") + b"\0"
        sent = 0
        received = 0
        while True:
            remaining = self._deadline - time.monotonic()
            if remaining <= 0:
                raise ResearchDenied("renderer_timeout", "Chromium research rendering timed out.")
            readable, writable, _ = select.select(
                [self._incoming], [self._outgoing] if sent < len(data) else [], [], remaining
            )
            if writable:
                sent += os.write(self._outgoing, data[sent : sent + 65536])
            if readable:
                chunk = os.read(self._incoming, 65536)
                if not chunk:
                    raise ResearchDenied(
                        "chromium_start_failed",
                        "Chromium closed its pipe; its sandbox or installation may be unavailable.",
                    )
                received += len(chunk)
                self._buffer.extend(chunk)
                if received > 8 * _MAX_PROTOCOL_BYTES or len(self._buffer) > _MAX_PROTOCOL_BYTES:
                    raise ResearchDenied(
                        "renderer_protocol", "Chromium protocol output exceeded its limit."
                    )
                while b"\0" in self._buffer:
                    frame, _, rest = self._buffer.partition(b"\0")
                    self._buffer = bytearray(rest)
                    message = json.loads(frame)
                    if isinstance(message, dict) and message.get("id") == self._seq:
                        result = message.get("result")
                        if "error" in message or not isinstance(result, dict):
                            raise ResearchDenied(
                                "renderer_protocol", "Chromium rejected a fixed research operation."
                            )
                        return result


def _stop_process(process: subprocess.Popen[bytes]) -> None:
    with contextlib.suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=1)
    except subprocess.TimeoutExpired:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=2)


class ChromiumRenderer:
    def render(self, content: str) -> tuple[str, str]:
        binary = trusted_chromium()
        if binary is None:
            raise ResearchDenied(
                "chromium_unavailable",
                "A trusted Linux Chromium install is required; no browser was launched.",
            )
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            raise ResearchDenied(
                "sandbox_unavailable",
                "Research cannot launch Chromium as root with its sandbox enabled.",
            )
        with tempfile.TemporaryDirectory(prefix="zoc-research-") as temporary:
            profile = Path(temporary)
            os.chmod(profile, 0o700)
            browser_in, writer = os.pipe()
            reader, browser_out = os.pipe()
            process: subprocess.Popen[bytes] | None = None
            try:
                env = {
                    "PATH": "/usr/bin:/bin",
                    "LANG": "C.UTF-8",
                    "HOME": temporary,
                    "TMPDIR": temporary,
                }
                if getattr(sys, "frozen", False):
                    command = [sys.executable, "--chromium-pipe"]
                else:
                    command = [sys.executable, "-P", "-m", "mcp_servers._chromium_pipe"]
                    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1])
                process = subprocess.Popen(
                    [*command, binary, str(browser_in), str(browser_out), temporary],
                    env=env,
                    cwd=temporary,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    pass_fds=(browser_in, browser_out),
                    start_new_session=True,
                )
                os.close(browser_in)
                os.close(browser_out)
                browser_in = browser_out = -1
                protocol = _PipeProtocol(reader, writer, time.monotonic() + _RENDER_SECONDS)
                target = protocol.call("Target.createTarget", {"url": "about:blank"})
                attached = protocol.call(
                    "Target.attachToTarget", {"targetId": target["targetId"], "flatten": True}
                )
                session = attached["sessionId"]
                protocol.call("Page.enable", {}, session)
                protocol.call("Network.enable", {}, session)
                protocol.call("Network.setBlockedURLs", {"urls": ["*"]}, session)
                protocol.call(
                    "Network.emulateNetworkConditions",
                    {"offline": True, "latency": 0, "downloadThroughput": 0, "uploadThroughput": 0},
                    session,
                )
                protocol.call("Emulation.setScriptExecutionDisabled", {"value": True}, session)
                tree = protocol.call("Page.getFrameTree", {}, session)
                protocol.call(
                    "Page.setDocumentContent",
                    {"frameId": tree["frameTree"]["frame"]["id"], "html": content},
                    session,
                )
                evaluated = protocol.call(
                    "Runtime.evaluate",
                    {"expression": _TEXT_EXPRESSION, "returnByValue": True, "timeout": 1000},
                    session,
                )
                remote = evaluated.get("result")
                value = remote.get("value") if isinstance(remote, dict) else None
                if "exceptionDetails" in evaluated or not isinstance(value, dict):
                    raise ResearchDenied(
                        "renderer_protocol", "Chromium could not extract the static page text."
                    )
                title, text = value.get("title", ""), value.get("text", "")
                if not isinstance(title, str) or not isinstance(text, str):
                    raise ResearchDenied(
                        "renderer_protocol", "Chromium returned invalid source text."
                    )
                return title[:500], text[:_MAX_TEXT_CHARS]
            finally:
                for fd in (browser_in, browser_out, reader, writer):
                    if fd >= 0:
                        with contextlib.suppress(OSError):
                            os.close(fd)
                if process is not None:
                    _stop_process(process)


def _failure(exc: Exception) -> dict[str, object]:
    code = exc.code if isinstance(exc, (ResearchDenied, RetrievalDenied)) else "research_failed"
    message = (
        str(exc)
        if isinstance(exc, (ResearchDenied, RetrievalDenied))
        else "Research retrieval or rendering failed."
    )
    result = error_result(message)
    result["code"] = code
    if isinstance(exc, ResearchDenied) and exc.url is not None:
        result["approvalRequest"] = {"url": exc.url, "origin": canonical_url(exc.url)[1]}
    return result


def research_page(
    arguments: Mapping[str, object],
    verifier: GrantVerifier,
    *,
    fetch: Callable[[str, OriginConsent], FetchedPage] = fetch_page,
    renderer: Renderer | None = None,
) -> dict[str, object]:
    try:
        if set(arguments) - {"url", "max_excerpts", "_researchGrant", "_researchRunId"}:
            raise ResearchDenied(
                "invalid_arguments", "Research accepts only a URL and excerpt limit."
            )
        url, origin = canonical_url(arguments.get("url"))
        maximum = arguments.get("max_excerpts", 4)
        if type(maximum) is not int or not 1 <= maximum <= 8:
            raise ResearchDenied(
                "invalid_arguments", "max_excerpts must be an integer from 1 to 8."
            )
        if offline_mode_enabled():
            raise ResearchDenied("offline", OFFLINE_ERROR)
        consent = verifier.verify(
            arguments.get("_researchGrant"), arguments.get("_researchRunId"), url
        )
        if renderer is None and trusted_chromium() is None:
            raise ResearchDenied(
                "chromium_unavailable",
                "A trusted Linux Chromium install is required; no page was fetched.",
            )
        page = fetch(url, consent)
        final_url, final_origin = canonical_url(page.url)
        if final_origin != origin:
            raise ResearchDenied(
                "approval_required",
                "A redirected origin needs separate research consent.",
                url=final_url,
            )
        if offline_mode_enabled():
            raise ResearchDenied("offline", OFFLINE_ERROR)
        title, text = (renderer or ChromiumRenderer()).render(structural_html(page.body))
        cleaned = _SPACE.sub(" ", text[:_MAX_TEXT_CHARS]).strip()
        if not cleaned:
            raise ResearchDenied(
                "empty_source",
                "The page had no static research text; dynamic pages are unsupported.",
            )
        excerpts = [
            {
                "text": cleaned[offset : offset + _MAX_EXCERPT_CHARS],
                "start": offset,
                "end": min(offset + _MAX_EXCERPT_CHARS, len(cleaned)),
            }
            for offset in range(
                0, min(len(cleaned), maximum * _MAX_EXCERPT_CHARS), _MAX_EXCERPT_CHARS
            )
        ]
        source: dict[str, object] = {
            "kind": "webpage",
            "url": final_url,
            "requestedUrl": url,
            "title": _SPACE.sub(" ", title).strip()[:500] or urlsplit(final_url).hostname,
            "retrievedAt": datetime.now(UTC).isoformat(),
            "provenance": "untrusted_web",
            "excerpts": excerpts,
            "truncated": len(cleaned) > maximum * _MAX_EXCERPT_CHARS
            or len(text) >= _MAX_TEXT_CHARS,
            "rendering": "chromium_static",
        }
        return {
            "content": [
                {"type": "text", "text": json.dumps({"sources": [source]}, ensure_ascii=False)}
            ],
            "structuredContent": {"sources": [source]},
            "isError": False,
        }
    except (
        ResearchDenied,
        RetrievalDenied,
        httpx.HTTPError,
        OSError,
        ValueError,
        KeyError,
        TypeError,
        subprocess.SubprocessError,
    ) as exc:
        return _failure(exc)


def build_server(*, verifier: GrantVerifier | None = None) -> Server:
    inherited_key = os.environ.pop(KEY_ENV, None)
    verifier = verifier or GrantVerifier(inherited_key)
    server = Server(name="zocai-browser-research")
    server.register(
        "research_status",
        "Inspect Chromium installation metadata without opening a browser or accessing the network.",
        {"type": "object", "properties": {}, "additionalProperties": False},
        lambda _args: {
            "content": [
                {
                    "type": "text",
                    "text": "Chromium installation metadata; browser execution has not been qualified.",
                }
            ],
            "structuredContent": {
                "installed": trusted_chromium() is not None,
                "platformSupported": sys.platform == "linux",
                "qualified": False,
                "approvalReady": verifier.configured,
                "supportsDynamicPages": False,
                "supportsAuthenticatedPages": False,
            },
            "isError": False,
        },
    )
    server.register(
        "research_page",
        "Read an approved public HTTPS page in an isolated Chromium worker. Returns untrusted URL/title/excerpts. Static HTML only; no authenticated pages or page instructions may grant tools.",
        {
            "type": "object",
            "properties": {
                "url": {"type": "string", "maxLength": 4096},
                "max_excerpts": {"type": "integer", "minimum": 1, "maximum": 8},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
        lambda arguments: research_page(arguments, verifier),
    )
    return server


def main() -> None:  # pragma: no cover - stdio worker entry point
    def stop(_signal: int, _frame: object) -> None:
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    build_server().serve(sys.stdin.buffer, sys.stdout.buffer, Path.cwd())


if __name__ == "__main__":  # pragma: no cover
    main()
