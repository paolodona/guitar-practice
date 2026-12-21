"""WS /api/v1/agent (docs/09 sections 6.2 and 6.4, task 5.2): the device agent's socket.

`Authorization: Bearer <token>` of an `agent`-kind session only: a browser cookie session, a
`cli` token or no token is refused before the handshake, and so is any request carrying an
`Origin` header (an agent is not a web page). The first frame must be `hello`:

* `protocol` differs from `PROTOCOL_VERSION` -> close 4001 ("update the agent").
* anything else first, or nothing within `HELLO_TIMEOUT_S` -> close 4002.

then the server answers `welcome` and the socket belongs to `hosted/live.py`'s relay. The
session is re-checked as the browser socket's is: revoked, expired or disabled-user -> 4003.
Heartbeat: the server pings every `hub.ping_s` (20 s) and answers the agent's pings.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from practice_agent import protocol as proto
from sqlmodel import Session

from .. import live
from ..auth.deps import _live_user
from ..auth.google import find_session

router = APIRouter()
log = logging.getLogger("practice.agent")

POLICY_VIOLATION = 1008
HELLO_TIMEOUT_S = 10.0


def _authenticate(engine, header: str | None):
    scheme, _, token = (header or "").partition(" ")
    if scheme.lower() != "bearer":
        return None
    with Session(engine) as db:
        row = find_session(db, token.strip())
        if row is not None and row.kind != "agent":
            row = None
        auth = _live_user(db, row)
        if auth is None:
            return None
        return auth.user.id, auth.session.id, auth.user.display_name or auth.user.email


@router.websocket("/agent")
async def agent_socket(ws: WebSocket) -> None:
    engine = ws.app.state.engine
    who = None
    if ws.headers.get("origin") is None:
        who = await run_in_threadpool(_authenticate, engine, ws.headers.get("authorization"))
    if who is None:
        await ws.close(code=POLICY_VIOLATION)
        return
    user_id, session_id, display_name = who
    await ws.accept()

    try:
        hello = proto.parse(
            json.loads(await asyncio.wait_for(ws.receive_text(), HELLO_TIMEOUT_S)),
            allowed=frozenset({"hello"}),
        )
    except (proto.ProtocolError, ValueError, TimeoutError):
        await ws.close(code=proto.CLOSE_BAD_HELLO, reason="expected hello")
        return
    except WebSocketDisconnect:
        return
    if not hello.compatible:
        await ws.close(code=proto.CLOSE_PROTOCOL_MISMATCH, reason="update the agent")
        return
    await ws.send_text(
        live.encode(
            proto.dump(proto.Welcome(session_id=session_id, display_name=display_name))
        )
    )

    link = live.AgentLink(
        user_id, session_id, engine, asyncio.get_running_loop(), display_name=display_name
    )

    async def pump() -> None:
        """The only writer: drain the queue, heartbeat, and re-check the session while idle."""
        last_ping = time.monotonic()
        while True:
            try:
                item = await asyncio.wait_for(link.queue.get(), live.hub.recheck_s)
            except TimeoutError:
                item = None
            if isinstance(item, live.CloseWith):
                await ws.close(code=item.code)
                return
            if not await run_in_threadpool(live.session_alive, engine, session_id):
                await ws.close(code=proto.CLOSE_REVOKED)
                return
            if item is not None:
                await ws.send_text(live.encode(item))
            if time.monotonic() - last_ping >= live.hub.ping_s:
                last_ping = time.monotonic()
                await ws.send_text(live.encode(proto.dump(proto.Ping())))

    async def listen() -> None:
        while True:
            try:
                message = json.loads(await ws.receive_text())
            except ValueError:
                continue
            await run_in_threadpool(live.hub.handle_agent, link, message)

    live.hub.connect_agent(link)
    tasks = [asyncio.create_task(pump()), asyncio.create_task(listen())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        live.hub.disconnect_agent(link)
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError, WebSocketDisconnect, RuntimeError):
                await task
