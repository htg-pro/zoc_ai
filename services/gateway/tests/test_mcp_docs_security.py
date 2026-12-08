"""Documentation SSRF, redirect, DNS pinning and response budget regressions."""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from mcp_servers import docs
from zocai_gateway import net_guard


@pytest.fixture(autouse=True)
def _fake_public_dns(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(net_guard, "_resolve", lambda _host: ("8.8.8.8",))


class _Chunks(httpx.SyncByteStream):
    def __init__(self, chunks: list[bytes]) -> None:
        self.chunks = chunks
        self.closed = False
        self.read = 0

    def __iter__(self) -> Any:
        for chunk in self.chunks:
            self.read += 1
            yield chunk

    def close(self) -> None:
        self.closed = True


@pytest.mark.parametrize(
    "url,allowlist",
    [
        ("http://127.0.0.1/", ("127.0.0.1",)),
        ("http://169.254.169.254/latest/meta-data", ("169.254.169.254",)),
        ("http://[::1]/", ("::1",)),
        ("http://100.64.0.1/", ("100.64.0.1",)),
        ("file://docs.python.org/etc/passwd", ("docs.python.org",)),
        ("https://user:password@docs.python.org/", ("docs.python.org",)),
        ("https://attacker.example/", docs.DEFAULT_DOCS_ALLOWLIST),
        ("https://docs.python.org.attacker.example/", docs.DEFAULT_DOCS_ALLOWLIST),
    ],
)
def test_denied_targets_never_reach_transport(url: str, allowlist: tuple[str, ...]) -> None:
    calls: list[httpx.Request] = []

    def transport(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        raise AssertionError("denied destination was requested")

    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        result = docs.fetch_docs(url, client, allowlist=allowlist)
    assert result["isError"] is True
    assert result["code"] == "network_denied"
    assert calls == []


@pytest.mark.parametrize("resolved", [(), ("8.8.8.8", "10.0.0.2"), ("100.64.0.1",)])
def test_resolution_is_fail_closed(
    monkeypatch: pytest.MonkeyPatch, resolved: tuple[str, ...]
) -> None:
    monkeypatch.setattr(net_guard, "_resolve", lambda _host: resolved)
    with httpx.Client(
        transport=httpx.MockTransport(lambda _r: pytest.fail("network attempted"))
    ) as client:
        result = docs.fetch_docs("https://docs.python.org", client)
    assert result["isError"] is True and result["code"] == "network_denied"


def test_public_connection_uses_validated_ip_and_original_host_and_sni(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    lookups: list[str] = []
    calls: list[httpx.Request] = []

    def resolve(host: str) -> tuple[str, ...]:
        lookups.append(host)
        return ("8.8.8.8",)

    def transport(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(200, stream=_Chunks([b"<b>Safe</b>"]))

    monkeypatch.setattr(net_guard, "_resolve", resolve)
    with httpx.Client(transport=httpx.MockTransport(transport), follow_redirects=True) as client:
        result = docs.fetch_docs("https://docs.python.org/3?x=1", client)
    assert result["text"] == "Safe"
    assert lookups == ["docs.python.org"]
    assert calls[0].url.host == "8.8.8.8"
    assert calls[0].headers["host"] == "docs.python.org"
    assert calls[0].extensions["sni_hostname"] == "docs.python.org"


@pytest.mark.parametrize(
    "destination", ["http://127.0.0.1/private", "https://attacker.example/private"]
)
def test_redirects_are_validated_before_connecting(destination: str) -> None:
    calls: list[httpx.Request] = []

    def transport(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(302, headers={"Location": destination})

    with httpx.Client(transport=httpx.MockTransport(transport), follow_redirects=True) as client:
        result = docs.fetch_docs("https://docs.python.org", client)
    assert result["isError"] is True and result["code"] == "network_denied"
    assert len(calls) == 1


def test_redirect_to_allowlisted_host_with_private_dns_is_denied(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        net_guard,
        "_resolve",
        lambda host: ("8.8.8.8",) if host == "docs.python.org" else ("192.168.1.2",),
    )
    calls: list[httpx.Request] = []

    def transport(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(307, headers={"location": "https://internal.example/x"})

    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        result = docs.fetch_docs(
            "https://docs.python.org", client, allowlist=("docs.python.org", "internal.example")
        )
    assert result["isError"] is True and len(calls) == 1


def test_redirect_chain_is_bounded() -> None:
    calls: list[httpx.Request] = []

    def transport(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(302, headers={"location": "/again"})

    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        result = docs.fetch_docs("https://docs.python.org", client)
    assert result["isError"] is True and len(calls) == 6


def test_streaming_body_limit_stops_reading_and_closes_response() -> None:
    chunks = _Chunks([b"x" * 600_000, b"y" * 600_000, b"never"])
    with httpx.Client(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, stream=chunks))
    ) as client:
        result = docs.fetch_docs("https://docs.python.org", client)
    assert result["isError"] is True and result["code"] == "response_too_large"
    assert chunks.read == 2 and chunks.closed


@pytest.mark.parametrize(
    "headers,code",
    [
        ({"content-length": str(docs.MAX_RESPONSE_BYTES + 1)}, "response_too_large"),
        ({"content-encoding": "gzip"}, "unsupported_encoding"),
    ],
)
def test_oversized_or_compressed_response_is_refused_before_body_read(
    headers: dict[str, str], code: str
) -> None:
    chunks = _Chunks([b"never"])
    with httpx.Client(
        transport=httpx.MockTransport(
            lambda _r: httpx.Response(200, headers=headers, stream=chunks)
        )
    ) as client:
        result = docs.fetch_docs("https://docs.python.org", client)
    assert result["isError"] is True and result["code"] == code
    assert chunks.read == 0 and chunks.closed


def test_entire_request_deadline_shrinks_each_socket_operation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [100.0]
    timeouts: list[float] = []

    class Socket:
        def read(self, _max_bytes: int, timeout: float) -> bytes:
            timeouts.append(timeout)
            return b"x"

    monkeypatch.setattr(docs.time, "monotonic", lambda: now[0])
    stream = docs._DeadlineStream(Socket(), deadline=110.0)
    stream.read(1, timeout=30)
    now[0] = 107.0
    stream.read(1, timeout=30)
    now[0] = 110.0
    with pytest.raises(docs.RetrievalDenied, match="10 second"):
        stream.read(1, timeout=30)
    assert timeouts == [10.0, 3.0]


def test_workspace_allowlist_cannot_be_absent_when_explicitly_empty() -> None:
    for arguments in ({"_networkAllowlist": []}, {"_networkAllowlist": "invalid"}):
        result = docs._fetch_docs_handler({"url": "https://docs.python.org", **arguments})
        assert result["isError"] is True and result["code"] == "network_denied"
