"""Per-call research consent, signed outside the model's tool argument surface."""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

KEY_ENV = "ZOC_RESEARCH_GRANT_KEY"
MAX_GRANT_SECONDS = 120
_HOST = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\Z")
_NONCE = re.compile(r"[A-Za-z0-9_-]{16,128}\Z")


class ResearchDenied(Exception):
    def __init__(self, code: str, message: str, *, url: str | None = None) -> None:
        self.code = code
        self.url = url
        super().__init__(message)


def canonical_url(raw: object) -> tuple[str, str]:
    """HTTPS/443 only; reject ambiguous authority parsing before any DNS or IO."""
    if (
        not isinstance(raw, str)
        or len(raw) > 4096
        or not raw
        or any(ord(ch) <= 32 or ord(ch) == 127 for ch in raw)
        or "\\" in raw
    ):
        raise ResearchDenied("invalid_url", "Research requires an unambiguous HTTPS URL.")
    try:
        parsed = urlsplit(raw)
        port = parsed.port
        host = (parsed.hostname or "").encode("idna").decode("ascii").lower()
    except (ValueError, UnicodeError) as exc:
        raise ResearchDenied("invalid_url", "Research URL has an invalid authority.") from exc
    if (
        parsed.scheme.lower() != "https"
        or parsed.username is not None
        or parsed.password is not None
        or port not in (None, 443)
        or not _HOST.fullmatch(host)
        or len(host) > 253
        or "." not in host
        or host.endswith(".")
        or any(
            not label or len(label) > 63 or label.startswith("-") or label.endswith("-")
            for label in host.split(".")
        )
    ):
        raise ResearchDenied("invalid_url", "Research permits public HTTPS origins on port 443.")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise ResearchDenied("invalid_url", "Research requires a public domain, not an IP literal.")
    origin = "https://" + host
    return urlunsplit(("https", host, parsed.path or "/", parsed.query, "")), origin


def _decode(segment: str) -> bytes:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", segment):
        raise ValueError("invalid base64url")
    return base64.b64decode(segment + "=" * (-len(segment) % 4), altchars=b"-_", validate=True)


@dataclass(frozen=True)
class OriginConsent:
    url: str
    origin: str
    run_id: str
    expires_at: int


class GrantVerifier:
    """The private key comes only from trusted native startup, never MCP inputs."""

    def __init__(self, key: str | None, *, clock: Callable[[], float] = time.time) -> None:
        self._key = key.encode("utf-8") if key and len(key) >= 32 else None
        self._clock = clock
        self._used: dict[str, int] = {}

    @property
    def configured(self) -> bool:
        return self._key is not None

    def verify(self, token: object, run_id: object, url: str) -> OriginConsent:
        if self._key is None:
            raise ResearchDenied(
                "approval_unavailable", "Research approval is unavailable in this launch."
            )
        if not isinstance(token, str) or len(token) > 8192 or not isinstance(run_id, str):
            raise ResearchDenied(
                "approval_required", "Approve this research URL before access.", url=url
            )
        now = int(self._clock())
        self._used = {nonce: exp for nonce, exp in self._used.items() if exp > now}
        try:
            payload, signature = token.split(".")
            expected = hmac.new(self._key, payload.encode("ascii"), hashlib.sha256).digest()
            if not hmac.compare_digest(expected, _decode(signature)):
                raise ValueError("signature")
            claims = json.loads(_decode(payload))
            if not isinstance(claims, dict) or set(claims) != {
                "v",
                "runId",
                "url",
                "origin",
                "expiresAt",
                "nonce",
            }:
                raise ValueError("claims")
            normalized, origin = canonical_url(url)
            expires = claims["expiresAt"]
            nonce = claims["nonce"]
            if (
                type(claims["v"]) is not int
                or claims["v"] != 1
                or not run_id
                or len(run_id) > 256
                or claims["runId"] != run_id
                or claims["url"] != normalized
                or claims["origin"] != origin
                or type(expires) is not int
                or not now < expires <= now + MAX_GRANT_SECONDS
                or not isinstance(nonce, str)
                or not _NONCE.fullmatch(nonce)
                or nonce in self._used
                or len(self._used) >= 4096
            ):
                raise ValueError("scope or expiry")
        except (ValueError, TypeError, KeyError, UnicodeError, ResearchDenied) as exc:
            raise ResearchDenied(
                "approval_required",
                "Research consent is missing, expired, or outside its scope.",
                url=url,
            ) from exc
        self._used[nonce] = expires
        return OriginConsent(normalized, origin, run_id, expires)
