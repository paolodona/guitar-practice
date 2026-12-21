"""One connection's life, and the reconnect loop around it (docs/09 section 6.2, 6.4).

`run_forever` returns an exit reason instead of raising for the three server-decided stops:
4001 (update the agent), 4003 (revoked), and a refused handshake. Everything else (a dropped
socket, 4009 "replaced by a newer connection of the same agent", the network being down)
reconnects after a jittered backoff that grows 1 s -> 60 s and resets after a welcome."""

from __future__ import annotations

import asyncio
import json
import platform
import random
import sys
from collections.abc import Awaitable, Callable
from enum import Enum
from typing import Any

from . import __version__
from . import protocol as proto
from .handler import Devices, handle_request, input_frame
from .transport import Closed, Connection, Connector, Refused

HEARTBEAT_S = 20.0
BACKOFF_MIN_S = 1.0
BACKOFF_MAX_S = 60.0
CLOSE_REPLACED = 4009


class Stop(Enum):
    UPDATE_AGENT = "update"
    REVOKED = "revoked"
    REFUSED = "refused"


STOP_MESSAGES = {
    Stop.UPDATE_AGENT: "The server speaks a different protocol version: update the agent "
                       "(`uv sync` in the repo, or reinstall practice-agent), then run it again.",
    Stop.REVOKED: "This device's credentials were revoked (or the session expired). Nothing was "
                  "deleted: pair again with `practice-agent pair <CODE> --server <URL>`.",
    Stop.REFUSED: "The server refused the credentials. Pair again with "
                  "`practice-agent pair <CODE> --server <URL>`.",
}


def backoff_delay(attempt: int, rand: Callable[[float, float], float] = random.uniform) -> float:
    """Jittered exponential: attempt 0 -> [1, 1], 1 -> [1, 2], 2 -> [2, 4] ... capped at 60."""
    ceiling = min(BACKOFF_MAX_S, BACKOFF_MIN_S * 2**attempt)
    floor = max(BACKOFF_MIN_S, ceiling / 2)
    return min(BACKOFF_MAX_S, max(BACKOFF_MIN_S, rand(floor, ceiling)))


class Session:
    def __init__(self, devices: Devices, *, heartbeat_s: float = HEARTBEAT_S,
                 welcome_timeout_s: float = 15.0):
        self.devices = devices
        self.heartbeat_s = heartbeat_s
        self.welcome_timeout_s = welcome_timeout_s
        self.welcomed = False

    async def run(self, conn: Connection) -> None:
        """Serve one connection until it closes (raises `Closed`)."""
        write_lock = asyncio.Lock()

        async def send(frame: dict[str, Any]) -> None:
            async with write_lock:
                await conn.send(json.dumps(frame))

        await send(proto.dump(proto.Hello(
            protocol=proto.PROTOCOL_VERSION, agent_version=__version__,
            os=sys.platform or platform.system(), drivers=self.devices.hello_drivers(),
        )))
        first = await asyncio.wait_for(conn.recv(), self.welcome_timeout_s)
        proto.parse(json.loads(first), allowed=frozenset({"welcome"}))
        self.welcomed = True
        await send(proto.dump(self.devices.report()))

        loop = asyncio.get_running_loop()
        self.devices.sink = lambda ev: loop.create_task(send(input_frame(ev)))
        requests: set[asyncio.Task] = set()

        async def heartbeat() -> None:
            while True:
                await asyncio.sleep(self.heartbeat_s)
                await send(proto.dump(proto.Ping()))

        async def reader() -> None:
            while True:
                try:
                    msg = proto.parse(json.loads(await conn.recv()),
                                      allowed=proto.SERVER_TO_AGENT)
                except (ValueError, proto.ProtocolError):
                    continue  # one bad frame never kills the link
                if msg.type == "ping":
                    await send(proto.dump(proto.Pong()))
                elif msg.type in ("list_patches", "sync_patches", "select_patch"):
                    task = asyncio.create_task(handle_request(self.devices, msg, send))
                    requests.add(task)
                    task.add_done_callback(requests.discard)

        tasks = [asyncio.create_task(heartbeat()), asyncio.create_task(reader())]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                t.result()  # re-raise Closed
        finally:
            self.devices.sink = None
            for t in [*tasks, *requests]:
                t.cancel()
            await asyncio.gather(*tasks, *requests, return_exceptions=True)


async def run_forever(
    devices: Devices,
    url: str,
    token: str,
    connector: Connector,
    *,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    rand: Callable[[float, float], float] = random.uniform,
    log: Callable[[str], None] = lambda m: print(m, file=sys.stderr),
    heartbeat_s: float = HEARTBEAT_S,
    max_connects: int | None = None,
) -> Stop | None:
    """Connect, serve, reconnect. Returns the `Stop` reason, or None after `max_connects`."""
    headers = {"Authorization": f"Bearer {token}"}
    attempt = 0
    connects = 0
    while max_connects is None or connects < max_connects:
        connects += 1
        session = Session(devices, heartbeat_s=heartbeat_s)
        code: int | None = None
        try:
            async with connector(url, headers) as conn:
                await session.run(conn)
        except Closed as exc:
            code = exc.code
        except Refused as exc:
            if exc.status in (401, 403):
                return Stop.REFUSED
            log(f"server answered HTTP {exc.status}; retrying")
        except (OSError, TimeoutError, ValueError, proto.ProtocolError) as exc:
            log(f"connection failed: {type(exc).__name__}")
        if session.welcomed:
            attempt = 0
        if code == proto.CLOSE_PROTOCOL_MISMATCH:
            return Stop.UPDATE_AGENT
        if code == proto.CLOSE_REVOKED:
            return Stop.REVOKED
        if code == CLOSE_REPLACED:
            log("replaced by a newer connection of this agent; reconnecting")
        delay = backoff_delay(attempt, rand)
        attempt += 1
        log(f"disconnected; reconnecting in {delay:.1f}s")
        await sleep(delay)
    return None
