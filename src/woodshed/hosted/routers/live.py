"""WS /api/v1/live (docs/09 sections 4.3 and 6.4, task 3.5).

Authenticated by the `practice_session` cookie (a `browser` session only; agent and CLI
tokens are never cookies) with the same Origin rule as `require_same_origin`: an Origin
header, when present, must be the public origin. A refused connect is closed before the
handshake completes. After that the socket belongs to `hosted/live.py`, which closes it
when the session dies and only ever sends events for setlists the user is a member of.

Client -> server: `ping` answers `pong`; `claim_input` and `agent_cmd` are the agent relay
(docs/09 section 6.4, task 5.2), handled by `hosted/live.py`. On connect the socket is sent
an `agent` frame (is an agent online, and its devices).
"""

from __future__ import annotations

import asyncio
import contextlib
import json

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from sqlmodel import Session

from .. import live
from ..auth.deps import _live_user
from ..auth.google import COOKIE_NAME, find_session

router = APIRouter()

POLICY_VIOLATION = 1008


def _authenticate(engine, token: str | None):
    with Session(engine) as db:
        row = find_session(db, token)
        if row is not None and row.kind != "browser":
            row = None
        auth = _live_user(db, row)
        return (auth.user.id, auth.session.id) if auth else None


def _origin_ok(ws: WebSocket) -> bool:
    from ..auth.deps import _origin

    origin = ws.headers.get("origin")
    if origin is None:
        return True
    settings = ws.app.state.settings
    expected = _origin(settings.public_url or f"{ws.url.scheme}://{ws.headers.get('host', '')}")
    return origin.strip().rstrip("/").lower() == expected


@router.websocket("/live")
async def live_socket(ws: WebSocket) -> None:
    engine = ws.app.state.engine
    if not _origin_ok(ws):
        await ws.close(code=POLICY_VIOLATION)
        return
    who = await run_in_threadpool(_authenticate, engine, ws.cookies.get(COOKIE_NAME))
    if who is None:
        await ws.close(code=POLICY_VIOLATION)
        return
    await ws.accept()
    conn = live.Connection(who[0], who[1], engine, asyncio.get_running_loop())
    live.hub.connect(conn)
    conn.send(await run_in_threadpool(live.hub.agent_status, who[0], engine))

    async def pump() -> None:
        """The only writer: drain the queue, and re-check the session while idle."""
        while True:
            try:
                item = await asyncio.wait_for(conn.queue.get(), live.hub.recheck_s)
            except TimeoutError:
                item = None
            if item is live.CLOSE or not await run_in_threadpool(
                live.session_alive, engine, conn.session_id
            ):
                await ws.close(code=POLICY_VIOLATION)
                return
            if item is not None:
                await ws.send_text(live.encode(item))

    async def listen() -> None:
        while True:
            text = await ws.receive_text()
            try:
                message = json.loads(text)
            except ValueError:
                continue
            if isinstance(message, dict):
                await run_in_threadpool(live.hub.handle_browser, conn, message)

    tasks = [asyncio.create_task(pump()), asyncio.create_task(listen())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        live.hub.disconnect(conn)
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError, WebSocketDisconnect, RuntimeError):
                await task
