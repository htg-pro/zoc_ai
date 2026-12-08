"""Bundled documentation & package-metadata MCP server (Part 4, §4.2, R15).

Exposes three tools, all retrieving over ``httpx`` (R15.8) through an injected
client seam so tests never touch the network:

* ``fetch_docs`` — fetch a URL and return its text with HTML markup removed by
  regex (R15.2); if the regex removal step raises, the retrieved text is
  returned unchanged (R15.3).
* ``search_npm`` — return exactly ``version``/``description``/``readme`` for the
  latest release from the npm registry (R15.5).
* ``search_pypi`` — return exactly ``version``/``description`` from the PyPI JSON
  API (R15.7).

Any retrieval failure or absent package yields a typed tool failure identifying
the requested resource or package (R15.9).
"""

from __future__ import annotations

import html
import ipaddress
import os
import re
import sys
import time
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import quote, urljoin, urlsplit

import httpcore
import httpx
from zocai_gateway.net_guard import (
    FETCH_TIMEOUT_SECONDS,
    MAX_RESPONSE_BYTES,
    OFFLINE_ERROR,
    check_url,
    offline_mode_enabled,
)

from ._mcp import Server, error_result

__all__ = ["build_server", "fetch_docs", "main", "search_npm", "search_pypi"]

NPM_REGISTRY_URL = "https://registry.npmjs.org/"
PYPI_JSON_URL = "https://pypi.org/pypi/"
_TIMEOUT_SECONDS = FETCH_TIMEOUT_SECONDS
_MAX_REDIRECTS = 5
# Direct requests outside the admitted gateway have a conservative public-docs
# policy. The host overwrites this with the workspace policy on every call.
DEFAULT_DOCS_ALLOWLIST = (
    "docs.python.org",
    "developer.mozilla.org",
    "readthedocs.io",
    "docs.rs",
    "registry.npmjs.org",
    "docs.npmjs.com",
    "pypi.org",
    "nodejs.org",
    "react.dev",
    "typescriptlang.org",
    "learn.microsoft.com",
    "docs.oracle.com",
    "docs.djangoproject.com",
    "angular.dev",
    "vuejs.org",
    "svelte.dev",
    "go.dev",
    "kubernetes.io",
    "docs.github.com",
    "docs.docker.com",
    "developers.cloudflare.com",
    "platform.openai.com",
)
_DNS_EXECUTOR = ThreadPoolExecutor(max_workers=4, thread_name_prefix="docs-dns")


class RetrievalDenied(Exception):
    def __init__(self, code: str, message: str) -> None:
        self.code = code
        super().__init__(message)


def _remaining(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RetrievalDenied("timeout", "documentation request exceeded the 10 second limit")
    return remaining


class _DeadlineStream(httpcore.NetworkStream):
    """Apply the *remaining total* budget to each socket operation."""

    def __init__(self, stream: httpcore.NetworkStream, deadline: float) -> None:
        self._stream = stream
        self._deadline = deadline

    def _timeout(self, timeout: float | None) -> float:
        remaining = _remaining(self._deadline)
        return remaining if timeout is None else min(timeout, remaining)

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return self._stream.read(max_bytes, timeout=self._timeout(timeout))

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self._stream.write(buffer, timeout=self._timeout(timeout))

    def close(self) -> None:
        self._stream.close()

    def start_tls(
        self, ssl_context: Any, server_hostname: str | None = None, timeout: float | None = None
    ) -> _DeadlineStream:
        return _DeadlineStream(
            self._stream.start_tls(ssl_context, server_hostname, self._timeout(timeout)),
            self._deadline,
        )

    def get_extra_info(self, info: str) -> Any:
        return self._stream.get_extra_info(info)


class _DeadlineBackend(httpcore.SyncBackend):
    def __init__(self, deadline: float) -> None:
        self._deadline = deadline

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Any = None,
    ) -> _DeadlineStream:
        remaining = _remaining(self._deadline)
        stream = super().connect_tcp(
            host,
            port,
            remaining if timeout is None else min(timeout, remaining),
            local_address,
            socket_options,
        )
        return _DeadlineStream(stream, self._deadline)


class _ResponseStream(httpx.SyncByteStream):
    def __init__(self, stream: Any) -> None:
        self._stream = stream

    def __iter__(self) -> Any:
        yield from self._stream

    def close(self) -> None:
        self._stream.close()


class _DeadlineTransport(httpx.BaseTransport):
    def __init__(self, deadline: float) -> None:
        self._pool = httpcore.ConnectionPool(
            ssl_context=httpx.create_ssl_context(trust_env=False),
            network_backend=_DeadlineBackend(deadline),
            max_connections=1,
            max_keepalive_connections=0,
        )

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        response = self._pool.handle_request(
            httpcore.Request(
                method=request.method,
                url=httpcore.URL(
                    scheme=request.url.raw_scheme,
                    host=request.url.raw_host,
                    port=request.url.port,
                    target=request.url.raw_path,
                ),
                headers=request.headers.raw,
                content=request.stream,
                extensions=request.extensions,
            )
        )
        return httpx.Response(
            response.status,
            headers=response.headers,
            stream=_ResponseStream(response.stream),
            extensions=response.extensions,
        )

    def close(self) -> None:
        self._pool.close()


def _validate_target(url: str, allowlist: tuple[str, ...], deadline: float) -> tuple[str, str]:
    parsed = urlsplit(url)
    if parsed.username is not None or parsed.password is not None:
        raise RetrievalDenied("network_denied", "URL credentials are not permitted")
    host = parsed.hostname or ""
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if not literal.is_global:
            raise RetrievalDenied("network_denied", "non-public address literals are not permitted")
    # Screen the host before DNS too, so arbitrary targets cannot consume the
    # resolver pool. check_url still verifies address space before final approval.
    normalized = host.lower().rstrip(".")
    if not any(
        normalized == entry or normalized.endswith("." + entry)
        for entry in (str(item).strip().lower().lstrip("*.").rstrip(".") for item in allowlist)
        if entry
    ):
        raise RetrievalDenied(
            "network_denied", "host is not in the documentation network allowlist"
        )
    future = _DNS_EXECUTOR.submit(check_url, url, allowlist=allowlist, enforce_allowlist=True)
    try:
        checked = future.result(timeout=_remaining(deadline))
    except TimeoutError as exc:
        future.cancel()
        raise RetrievalDenied(
            "timeout", "documentation DNS lookup exceeded the 10 second limit"
        ) from exc
    if not checked.allowed:
        raise RetrievalDenied("network_denied", checked.reason)
    # Resolution failure and every non-global address fail closed, including
    # shared carrier address ranges and mixed public/private DNS responses.
    if not checked.resolved or any(
        not ipaddress.ip_address(ip).is_global for ip in checked.resolved
    ):
        raise RetrievalDenied(
            "network_denied", "host did not resolve exclusively to public addresses"
        )
    address = checked.resolved[0]
    # Connect to this validated literal, preserving the original Host and TLS
    # SNI. There is no second hostname lookup for an attacker to rebind.
    pinned = str(httpx.URL(url).copy_with(host=address))
    return pinned, host


def _retrieve(url: str, client: HttpClient | None, allowlist: tuple[str, ...]) -> HttpResponse:
    deadline = time.monotonic() + _TIMEOUT_SECONDS
    if client is None:
        with httpx.Client(
            transport=_DeadlineTransport(deadline),
            trust_env=False,
            timeout=_TIMEOUT_SECONDS,
            follow_redirects=False,
        ) as secure_client:
            return _retrieve_with_client(url, secure_client, allowlist, deadline)
    return _retrieve_with_client(url, client, allowlist, deadline)


def _retrieve_with_client(
    url: str, client: HttpClient, allowlist: tuple[str, ...], deadline: float
) -> HttpResponse:
    for hop in range(_MAX_REDIRECTS + 1):
        pinned, hostname = _validate_target(url, allowlist, deadline)
        if isinstance(client, httpx.Client):
            # Never hand redirects to the client: each destination needs its own
            # allowlist, DNS, address and deadline checks.
            with client.stream(
                "GET",
                pinned,
                follow_redirects=False,
                headers={"Host": urlsplit(url).netloc, "Accept-Encoding": "identity"},
                extensions={"sni_hostname": hostname},
                timeout=_remaining(deadline),
            ) as response:
                if response.status_code in {301, 302, 303, 307, 308}:
                    location = response.headers.get("location")
                    if not location or hop == _MAX_REDIRECTS:
                        raise RetrievalDenied(
                            "network_denied", "invalid or excessive documentation redirects"
                        )
                    url = urljoin(url, location)
                    continue
                response.raise_for_status()
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise RetrievalDenied(
                        "unsupported_encoding",
                        "compressed documentation responses are not permitted",
                    )
                content_length = response.headers.get("content-length", "")
                if content_length.isdigit() and int(content_length) > MAX_RESPONSE_BYTES:
                    raise RetrievalDenied(
                        "response_too_large", "documentation response exceeds 1 MB"
                    )
                body = bytearray()
                # Reading raw bytes and refusing compression prevents a small
                # encoded chunk from expanding beyond the body budget in memory.
                for chunk in response.iter_raw():
                    _remaining(deadline)
                    if len(body) + len(chunk) > MAX_RESPONSE_BYTES:
                        raise RetrievalDenied(
                            "response_too_large", "documentation response exceeds 1 MB"
                        )
                    body.extend(chunk)
                return httpx.Response(
                    response.status_code, headers=response.headers, content=bytes(body)
                )
        # Deterministic injected clients are a no-network test seam. Target
        # admission still happens first and response bytes remain bounded.
        fake_response = client.get(pinned)
        _remaining(deadline)
        if len(fake_response.text.encode("utf-8")) > MAX_RESPONSE_BYTES:
            raise RetrievalDenied("response_too_large", "documentation response exceeds 1 MB")
        return fake_response
    raise RetrievalDenied("network_denied", "too many documentation redirects")


def _failure(message: str, exc: Exception) -> dict[str, object]:
    result = error_result(message)
    result["code"] = exc.code if isinstance(exc, RetrievalDenied) else "retrieval_failed"
    if isinstance(exc, RetrievalDenied):
        result["content"][0]["text"] += f": {exc}"  # type: ignore[index]
    return result


_SCRIPT_STYLE_RE = re.compile(r"<(script|style)\b[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")


class HttpResponse(Protocol):
    """The response surface the docs server needs from its client."""

    @property
    def text(self) -> str: ...

    def json(self) -> Any: ...


class HttpClient(Protocol):
    """An ``httpx``-like client seam (``get`` returning an :class:`HttpResponse`)."""

    def get(self, url: str) -> HttpResponse: ...


def _nonempty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _as_str(value: object) -> str:
    return value if isinstance(value, str) else ""


def _strip_html(text: str) -> str:
    """Remove HTML markup from ``text`` with regexes (R15.2).

    ``<script>``/``<style>`` blocks are dropped, entities are unescaped, and the
    remaining tags are stripped last so no ``<...>`` markup survives, then runs
    of whitespace are collapsed.
    """
    without_blocks = _SCRIPT_STYLE_RE.sub(" ", text)
    unescaped = html.unescape(without_blocks)
    without_tags = _TAG_RE.sub(" ", unescaped)
    return _WHITESPACE_RE.sub(" ", without_tags).strip()


def fetch_docs(
    url: str,
    client: HttpClient | None = None,
    *,
    allowlist: tuple[str, ...] = DEFAULT_DOCS_ALLOWLIST,
) -> dict[str, object]:
    """Fetch ``url`` and return its de-marked-up text (R15.2), else raw on regex
    failure (R15.3); a retrieval failure yields a typed failure naming ``url``
    (R15.9)."""
    try:
        body = _retrieve(url, client, allowlist).text
    except Exception as exc:
        return _failure(f"fetch_docs failed to retrieve {url!r}", exc)
    try:
        cleaned = _strip_html(body)
    except Exception:
        cleaned = body  # R15.3: regex processing failed → return page text unchanged
    return {"content": [{"type": "text", "text": cleaned}], "isError": False, "text": cleaned}


def search_npm(
    package: str,
    client: HttpClient | None = None,
    *,
    allowlist: tuple[str, ...] = DEFAULT_DOCS_ALLOWLIST,
) -> dict[str, object]:
    """Return exactly ``version``/``description``/``readme`` for ``package`` (R15.5)."""
    url = NPM_REGISTRY_URL + quote(package, safe="")
    try:
        data = _retrieve(url, client, allowlist).json()
    except Exception as exc:
        return _failure(f"search_npm failed to retrieve package {package!r}", exc)
    if not isinstance(data, Mapping):
        return error_result(f"search_npm found no package {package!r}")

    dist_tags = data.get("dist-tags")
    latest = dist_tags.get("latest") if isinstance(dist_tags, Mapping) else None
    if not _nonempty(latest):
        return error_result(f"search_npm found no package {package!r}")

    versions = data.get("versions")
    version_obj = versions.get(latest) if isinstance(versions, Mapping) else None
    description = ""
    readme = ""
    if isinstance(version_obj, Mapping):
        description = _as_str(version_obj.get("description"))
        readme = _as_str(version_obj.get("readme"))
    if not description:
        description = _as_str(data.get("description"))
    if not readme:
        readme = _as_str(data.get("readme"))

    metadata = {"version": str(latest), "description": description, "readme": readme}
    return {
        "content": [{"type": "text", "text": f"{package} {latest}"}],
        "isError": False,
        "metadata": metadata,
    }


def search_pypi(
    package: str,
    client: HttpClient | None = None,
    *,
    allowlist: tuple[str, ...] = DEFAULT_DOCS_ALLOWLIST,
) -> dict[str, object]:
    """Return exactly ``version``/``description`` for ``package`` (R15.7)."""
    url = PYPI_JSON_URL + quote(package, safe="") + "/json"
    try:
        data = _retrieve(url, client, allowlist).json()
    except Exception as exc:
        return _failure(f"search_pypi failed to retrieve package {package!r}", exc)
    info = data.get("info") if isinstance(data, Mapping) else None
    if not isinstance(info, Mapping):
        return error_result(f"search_pypi found no package {package!r}")

    version = info.get("version")
    if not _nonempty(version):
        return error_result(f"search_pypi found no package {package!r}")

    description = _as_str(info.get("summary")) or _as_str(info.get("description"))
    metadata = {"version": str(version), "description": description}
    return {
        "content": [{"type": "text", "text": f"{package} {version}"}],
        "isError": False,
        "metadata": metadata,
    }


_FETCH_DOCS_SCHEMA: dict[str, object] = {
    "type": "object",
    "properties": {"url": {"type": "string", "description": "The documentation URL to fetch."}},
    "required": ["url"],
    "additionalProperties": False,
}
_PACKAGE_SCHEMA: dict[str, object] = {
    "type": "object",
    "properties": {"package": {"type": "string", "description": "The package name."}},
    "required": ["package"],
    "additionalProperties": False,
}


def _fetch_docs_handler(arguments: dict[str, object]) -> dict[str, object]:
    if offline_mode_enabled():
        return error_result(OFFLINE_ERROR)
    url = str(arguments.get("url", ""))
    return fetch_docs(url, allowlist=_call_allowlist(arguments))


def _search_npm_handler(arguments: dict[str, object]) -> dict[str, object]:
    if offline_mode_enabled():
        return error_result(OFFLINE_ERROR)
    package = str(arguments.get("package", ""))
    return search_npm(package, allowlist=_call_allowlist(arguments))


def _search_pypi_handler(arguments: dict[str, object]) -> dict[str, object]:
    if offline_mode_enabled():
        return error_result(OFFLINE_ERROR)
    package = str(arguments.get("package", ""))
    return search_pypi(package, allowlist=_call_allowlist(arguments))


def _call_allowlist(arguments: Mapping[str, object]) -> tuple[str, ...]:
    if "_networkAllowlist" not in arguments:
        return DEFAULT_DOCS_ALLOWLIST
    entries = arguments["_networkAllowlist"]
    if not isinstance(entries, list) or not all(isinstance(entry, str) for entry in entries):
        return ()
    return tuple(entries)


def build_server() -> Server:
    """Build the docs :class:`Server` with fetch_docs/search_npm/search_pypi registered."""
    server = Server(name="zocai-docs", version="1.0.0")
    server.register(
        "fetch_docs",
        "Fetch a documentation page and return its text with HTML markup removed.",
        _FETCH_DOCS_SCHEMA,
        _fetch_docs_handler,
    )
    server.register(
        "search_npm",
        "Look up an npm package's latest version, description, and readme.",
        _PACKAGE_SCHEMA,
        _search_npm_handler,
    )
    server.register(
        "search_pypi",
        "Look up a PyPI package's version and description.",
        _PACKAGE_SCHEMA,
        _search_pypi_handler,
    )
    return server


def main() -> None:  # pragma: no cover - real stdio entry point
    workspace_root = Path(os.environ.get("ZOC_WORKSPACE_ROOT") or Path.cwd()).resolve()
    build_server().serve(sys.stdin.buffer, sys.stdout.buffer, workspace_root)


if __name__ == "__main__":  # pragma: no cover
    main()
