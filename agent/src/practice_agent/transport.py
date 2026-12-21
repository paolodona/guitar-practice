"""The connection seam. The session code talks to a `Connection`; production wraps the
`websockets` client, tests pass an in-memory one. Nothing else in the agent touches a socket."""

from __future__ import annotations

import contextlib
from collections.abc import AsyncIterator, Callable
from typing import Protocol

import websockets
from websockets.asyncio.client import connect as ws_connect


class Closed(Exception):
    """The peer closed the socket (or it dropped). `code` is the close code, None if abnormal."""

    def __init__(self, code: int | None = None, reason: str = ""):
        super().__init__(f"closed: {code} {reason}".strip())
        self.code = code
        self.reason = reason


class Refused(Exception):
    """The server refused the handshake (HTTP status, e.g. 401/403 for bad credentials)."""

    def __init__(self, status: int):
        super().__init__(f"handshake refused: HTTP {status}")
        self.status = status


class Connection(Protocol):
    async def send(self, text: str) -> None: ...
    async def recv(self) -> str: ...  # raises Closed


#: (url, headers) -> async context manager yielding a Connection; raises Refused / OSError.
Connector = Callable[[str, dict[str, str]], contextlib.AbstractAsyncContextManager[Connection]]


class _WsConnection:
    def __init__(self, ws):
        self._ws = ws

    async def send(self, text: str) -> None:
        try:
            await self._ws.send(text)
        except websockets.ConnectionClosed as exc:
            raise Closed(exc.rcvd.code if exc.rcvd else None) from exc

    async def recv(self) -> str:
        try:
            msg = await self._ws.recv()
        except websockets.ConnectionClosed as exc:
            raise Closed(exc.rcvd.code if exc.rcvd else None,
                         exc.rcvd.reason if exc.rcvd else "") from exc
        return msg if isinstance(msg, str) else msg.decode()


@contextlib.asynccontextmanager
async def websocket_connector(url: str, headers: dict[str, str]) -> AsyncIterator[Connection]:
    try:
        async with ws_connect(url, additional_headers=headers, open_timeout=15,
                              ping_interval=None) as ws:
            yield _WsConnection(ws)
    except websockets.InvalidStatus as exc:
        raise Refused(exc.response.status_code) from exc
