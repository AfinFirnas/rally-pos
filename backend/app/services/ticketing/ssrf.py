"""Outbound URL guard for organizer-configured ticketing endpoints (anti-SSRF).

An organizer types the endpoint URL, so the server must never be tricked into
calling its own network: the URL must be HTTPS (plain HTTP only outside
production, and never for KYUUCON), carry no credentials, and every address
its host resolves to must be public. The check runs when the config is saved
AND right before each upstream call (DNS can change in between), and the HTTP
client then connects to the address that passed (http.py), so a name cannot
resolve to something else a moment later. Redirects are never followed by the
ticketing HTTP client.

TICKETING_ALLOW_PRIVATE_HOSTS=1 lifts the private-address block for local
development against a mock server; it is ignored unless APP_ENV is a
development environment.
"""

from __future__ import annotations

import asyncio
import ipaddress
import os
import socket
from collections.abc import Awaitable, Callable, Iterable
from urllib.parse import urlsplit

from ...config import is_development
from .models import TicketingConfigError

Resolver = Callable[[str, int], Awaitable[Iterable[str]]]

_BLOCKED_HOSTNAMES = {"localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"}
_BLOCKED_SUFFIXES = (".localhost", ".local", ".internal", ".home.arpa")


_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def private_hosts_allowed() -> bool:
    return is_development() and os.getenv("TICKETING_ALLOW_PRIVATE_HOSTS", "").strip() in {"1", "true", "yes"}


def is_public_ip(raw: str) -> bool:
    try:
        ip = ipaddress.ip_address(raw.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        # IPv6 spellings that end up at an IPv4 address are judged by that address.
        embedded = ip.ipv4_mapped or ip.sixtofour or (ip.teredo[1] if ip.teredo else None)
        if embedded is None and ip in _NAT64:
            embedded = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        if embedded is not None:
            return is_public_ip(str(embedded))
    return ip.is_global and not (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


async def default_resolver(host: str, port: int) -> list[str]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return sorted({info[4][0] for info in infos})


def check_url_shape(url: str, *, require_https: bool) -> tuple[str, int]:
    """Static checks (no DNS). Returns (host, port)."""
    raw = (url or "").strip()
    if not raw or len(raw) > 2048:
        raise TicketingConfigError("Endpoint URL is required (max 2048 characters).")
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError as exc:
        raise TicketingConfigError("Endpoint URL is not a valid URL.") from exc
    scheme = parts.scheme.lower()
    https_only = require_https or not is_development()
    if scheme != "https" and not (scheme == "http" and not https_only):
        raise TicketingConfigError(
            "Endpoint URL must use https://." if https_only else "Endpoint URL must use https:// (or http:// in development)."
        )
    if parts.username or parts.password:
        raise TicketingConfigError("Endpoint URL must not contain credentials. Use the API Key field instead.")
    if parts.fragment:
        raise TicketingConfigError("Endpoint URL must not contain a #fragment.")
    host = (parts.hostname or "").rstrip(".").lower()
    if not host:
        raise TicketingConfigError("Endpoint URL needs a host name.")
    if not private_hosts_allowed():
        if host in _BLOCKED_HOSTNAMES or host.endswith(_BLOCKED_SUFFIXES):
            raise TicketingConfigError("Endpoint URL must point to a public internet host.")
        try:
            ipaddress.ip_address(host.strip("[]"))
        except ValueError:
            pass
        else:
            if not is_public_ip(host.strip("[]")):
                raise TicketingConfigError("Endpoint URL must point to a public internet address.")
    return host, port or (443 if scheme == "https" else 80)


async def ensure_public_url(url: str, *, require_https: bool, resolver: Resolver | None = None) -> None:
    host, port = check_url_shape(url, require_https=require_https)
    if not private_hosts_allowed():
        await resolve_public(host, port, resolver=resolver)


async def resolve_public(host: str, port: int, *, resolver: Resolver | None = None) -> list[str]:
    """The host's addresses; raises unless every one of them is public."""
    resolve = resolver or default_resolver
    try:
        addresses = list(await resolve(host, port))
    except (OSError, UnicodeError) as exc:
        raise TicketingConfigError(f"Endpoint host {host} could not be resolved.") from exc
    if not addresses:
        raise TicketingConfigError(f"Endpoint host {host} could not be resolved.")
    if not all(is_public_ip(addr) for addr in addresses):
        raise TicketingConfigError("Endpoint URL resolves to a private or internal address, which is not allowed.")
    return addresses
