"""`POST /api/v1/auth/pair` (docs/09 section 6.2; the server side is routers/pairing.py)."""

from __future__ import annotations

import platform
from urllib.parse import urlsplit

import httpx

from .errors import AgentError

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def normalise_server(server: str) -> str:
    parts = urlsplit(server if "://" in server else f"https://{server}")
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise AgentError(f"not a server URL: {server!r} (expected https://host)")
    if parts.scheme == "http" and parts.hostname not in LOCAL_HOSTS:
        raise AgentError("refusing plain http for a non-local server: the token would travel "
                         "in clear. Use https://.")
    return f"{parts.scheme}://{parts.netloc}"


def agent_ws_url(server: str) -> str:
    base = normalise_server(server)
    return ("wss://" if base.startswith("https://") else "ws://") + base.split("://", 1)[1] \
        + "/api/v1/agent"


def default_label() -> str:
    return platform.node() or "agent"


def redeem(server: str, code: str, label: str, *, client: httpx.Client | None = None) -> str:
    """Exchange a pairing code for a bearer token. The token is returned, never printed."""
    base = normalise_server(server)
    own = client is None
    http = client or httpx.Client(timeout=15)
    try:
        resp = http.post(f"{base}/api/v1/auth/pair",
                         json={"code": code.strip(), "kind": "agent", "label": label[:80]})
    except httpx.HTTPError as exc:
        raise AgentError(f"cannot reach {base}: {type(exc).__name__}") from None
    finally:
        if own:
            http.close()
    if resp.status_code == 401:
        raise AgentError("that code is wrong, used or expired: make a new one in Settings")
    if resp.status_code == 429:
        raise AgentError("too many wrong tries from this address: wait 10 minutes")
    if resp.status_code != 200:
        raise AgentError(f"the server answered HTTP {resp.status_code}")
    try:
        return resp.json()["token"]
    except (ValueError, KeyError, TypeError):
        raise AgentError("the server's answer had no token") from None
