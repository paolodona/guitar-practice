"""In-memory server socket helpers for the agent tests (not a conftest: a bare `conftest`
import would collide with tests/hosted/conftest.py when both trees are collected)."""

from __future__ import annotations

import asyncio
import contextlib
import json

from practice_agent.transport import Closed


class FakeConn:
    """Both ends of one socket: the agent uses send/recv, the test plays the server."""

    def __init__(self):
        self._to_agent: asyncio.Queue = asyncio.Queue()
        self._from_agent: asyncio.Queue = asyncio.Queue()

    # agent side (the transport.Connection protocol)
    async def send(self, text: str) -> None:
        self._from_agent.put_nowait(text)

    async def recv(self) -> str:
        item = await self._to_agent.get()
        if isinstance(item, Closed):
            raise item
        return item

    # server side
    def server_send(self, frame: dict) -> None:
        self._to_agent.put_nowait(json.dumps(frame))

    def server_close(self, code: int | None) -> None:
        self._to_agent.put_nowait(Closed(code))

    async def server_recv(self, timeout: float = 2.0) -> dict:
        return json.loads(await asyncio.wait_for(self._from_agent.get(), timeout))

    async def handshake(self) -> list[dict]:
        """hello -> welcome -> devices; returns [hello, devices]."""
        hello = await self.server_recv()
        assert hello["type"] == "hello"
        self.server_send({"type": "welcome", "session_id": "s1", "display_name": "Ada"})
        devices = await self.server_recv()
        assert devices["type"] == "devices"
        return [hello, devices]


def scripted_connector(*scripts):
    """A Connector: the n-th connect runs scripts[n] (an `async def (conn)`) as the server.
    A script ending closes with whatever it sent via server_close. Records every connect."""
    connects: list[dict] = []

    @contextlib.asynccontextmanager
    async def connector(url, headers):
        index = len(connects)
        connects.append({"url": url, "headers": headers})
        script = scripts[min(index, len(scripts) - 1)]
        if isinstance(script, BaseException):
            raise script
        conn = FakeConn()
        task = asyncio.create_task(script(conn))
        try:
            yield conn
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    connector.connects = connects
    return connector
