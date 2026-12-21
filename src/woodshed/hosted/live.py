"""The live hub (docs/09 section 6.4, task 3.5): who is connected, and what to tell them.

**One uvicorn worker is a load-bearing assumption.** The hub is plain in-process state
(a list of open sockets). With two workers a change committed in worker 1 would never
reach a socket held by worker 2, and nothing would say so. Running more than one worker
needs a real bus (Redis pub/sub, Postgres LISTEN) behind `publish`; until then the
deployment is `--workers 1` and that is not a tuning knob.

Security shape:

* A socket is authenticated once, at connect, by the router. It is then **re-checked**:
  every `recheck_s` seconds and on every publish, the session row must still exist
  (logout deletes it, a revoked or expired or disabled-user session fails the same test),
  or the socket is closed. This one poll covers every way a session can die.
* Membership is checked **per publish**, never cached on the connection: a setlist event
  goes to a socket only if its user is a member of that setlist *right now*. An ex-member
  or a stranger receives nothing, and nothing about the setlist leaks through the hub.
* Delivery is after commit: the hub hangs on `setlist_ops.add_post_commit`, which
  `apply_change` runs once the transaction is committed.

Publishing is called from request threads (sync endpoints run in a threadpool) while
every socket lives on an event loop, so a connection is only ever written through
`call_soon_threadsafe` onto its own queue; one pump task per socket drains that queue.
"""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

from practice_agent import protocol as proto
from sqlalchemy import Engine
from sqlmodel import Session, select

from . import setlist_ops
from .auth.google import iso, utcnow
from .db.models import (
    AgentDevice,
    AuthSession,
    Setlist,
    SetlistMember,
    User,
    new_id,
)

CLOSE = object()  # queue sentinel: the pump closes the socket


def session_alive(engine: Engine, session_id: str) -> bool:
    """The auth session row still exists, is not revoked or expired, and its user is live."""
    with Session(engine) as db:
        row = db.get(AuthSession, session_id)
        if row is None or row.revoked_at is not None or row.expires_at <= iso(utcnow()):
            return False
        user = db.get(User, row.user_id)
        return user is not None and user.disabled_at is None


@dataclass(eq=False)
class Connection:
    user_id: str
    session_id: str
    engine: Engine
    loop: asyncio.AbstractEventLoop
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)

    def send(self, message: Any) -> None:
        """Thread-safe: callable from any thread, delivered in order by the pump."""
        try:
            self.loop.call_soon_threadsafe(self.queue.put_nowait, message)
        except RuntimeError:  # the loop is already closed; the socket is gone
            pass


def summarize(kind: str, payload: dict[str, Any]) -> str:
    title = payload.get("title") or "a song"
    match kind:
        case "entry_added":
            return f"added '{title}'"
        case "entry_removed":
            return f"removed '{title}'"
        case "reordered":
            return "reordered the setlist"
        case "defaults_changed":
            return f"changed the defaults of a song ({', '.join(payload.get('to', {}))})"
        case "renamed":
            return "changed the setlist details"
        case "tuning_changed":
            return f"changed the tuning to {payload.get('to', {}).get('tuning') or 'none'}"
        case "member_joined":
            return "joined the setlist"
        case "member_left":
            return "left the setlist"
        case "member_removed":
            return "removed a member"
        case "deleted":
            return "deleted the setlist"
    return kind.replace("_", " ")


# --- the agent relay (docs/09 section 6.4, task 5.2) ---------------------------------------
#
# Browser sockets live in `Hub._connections`; a device agent's socket is an `AgentLink` in
# `Hub._agents`. They never mix: `publish` and `publish_setlist` reach browsers only.
# Everything is keyed by the *user*, so one user can never see or command another's agent.
#
# Program Changes have two keys (section 6.5). This module holds the server's: a `select_patch`
# for a device whose `agent_devices.send_program_changes` is off is answered `pc_disabled` here
# and never reaches the agent. The agent's own local key comes back as `pc_disabled_locally`.


@dataclass(eq=False)
class CloseWith:
    """Queue sentinel for an agent socket: close with this WebSocket code."""

    code: int


@dataclass(eq=False)
class AgentLink(Connection):
    """A connected agent: the devices it last reported, and the requests awaiting a result
    (server-side req_id -> (the asking browser socket, that browser's own req_id))."""

    display_name: str = ""
    devices: list[proto.DeviceReport] = field(default_factory=list)
    pending: dict[str, tuple[Connection, str]] = field(default_factory=dict)


def _error(req_id: str, code: str, message: str) -> dict[str, Any]:
    return proto.dump(
        proto.AgentResult(
            req_id=req_id, ok=False, error=proto.ErrorBody(code=code, message=message)
        )
    )


class AgentRelay:
    """Mixed into `Hub` below (kept apart only to keep the setlist code above readable)."""

    def _init_agents(self) -> None:
        self.ping_s: float = 20.0  # heartbeat; also keeps a proxy's idle timeout away
        self._agents: list[AgentLink] = []
        self._claims: dict[str, Connection] = {}  # user id -> the socket that claimed input last

    # registry ------------------------------------------------------------------

    def connect_agent(self, link: AgentLink) -> None:
        with self._lock:
            stale = [a for a in self._agents if a.session_id == link.session_id]
            self._agents.append(link)
        for old in stale:  # reconnected before the old socket was noticed dead
            old.send(CloseWith(4009))
        self.publish_agent_status(link.user_id, link.engine)

    def disconnect_agent(self, link: AgentLink) -> None:
        with self._lock:
            if link in self._agents:
                self._agents.remove(link)
        pending, link.pending = link.pending, {}
        for asker, req_id in pending.values():
            asker.send(_error(req_id, "agent_offline", "the agent disconnected"))
        self.publish_agent_status(link.user_id, link.engine)

    def kick_agent_session(self, session_id: str) -> None:
        """A device was revoked: close its socket now with 4003 (the pump would notice at
        the next recheck anyway)."""
        with self._lock:
            links = [a for a in self._agents if a.session_id == session_id]
        for link in links:
            link.send(CloseWith(proto.CLOSE_REVOKED))

    def _links(self, user_id: str) -> list[AgentLink]:
        with self._lock:
            return [a for a in self._agents if a.user_id == user_id]

    def agent_count(self) -> int:
        with self._lock:
            return len(self._agents)

    def online_devices(self, user_id: str) -> dict[tuple[str, str, str], proto.DeviceReport]:
        """(session_id, driver, device_id) -> what the connected agent last reported."""
        return {
            (link.session_id, d.driver, d.device_id): d
            for link in self._links(user_id)
            for d in link.devices
        }

    # status to browsers ---------------------------------------------------------

    def agent_status(self, user_id: str, engine: Engine) -> dict[str, Any]:
        links = self._links(user_id)
        devices: list[proto.BrowserDevice] = []
        if links:
            with Session(engine) as db:
                rows = db.exec(
                    select(AgentDevice).where(
                        AgentDevice.session_id.in_({a.session_id for a in links})  # type: ignore[attr-defined]
                    )
                ).all()
            by_key = {(r.session_id, r.driver, r.device_id): r for r in rows}
            for link in links:
                for d in link.devices:
                    row = by_key.get((link.session_id, d.driver, d.device_id))
                    if row is None:
                        continue
                    devices.append(
                        proto.BrowserDevice(
                            **d.model_dump(),
                            id=row.id,
                            online=True,
                            send_program_changes=bool(row.send_program_changes),
                        )
                    )
        return proto.dump(proto.AgentStatus(online=bool(links), devices=devices))

    def publish_agent_status(self, user_id: str, engine: Engine) -> None:
        sockets = [c for c in self._snapshot() if c.user_id == user_id]
        if not sockets:
            return
        message = self.agent_status(user_id, engine)
        for conn in sockets:
            conn.send(message)

    # browser -> server ----------------------------------------------------------

    def claim_input(self, conn: Connection) -> None:
        """The LAST claimer is the only receiver of relayed `input`, so two open tabs never
        both act on one press."""
        self._claims[conn.user_id] = conn

    def release(self, conn: Connection) -> None:
        if self._claims.get(conn.user_id) is conn:
            del self._claims[conn.user_id]

    def handle_browser(self, conn: Connection, message: Any) -> None:
        """Runs in a worker thread (it reads the database)."""
        try:
            msg = proto.parse(message, allowed=proto.BROWSER_SENDS)
        except proto.ProtocolError:
            return
        match msg:
            case proto.Ping():
                conn.send({"type": "pong"})
            case proto.ClaimInput():
                self.claim_input(conn)
            case proto.AgentCmd():
                self._command(conn, msg)

    def _command(self, conn: Connection, cmd: proto.AgentCmd) -> None:
        links = self._links(conn.user_id)  # this user's agents only, by construction
        if not links:
            conn.send(_error(cmd.req_id, "agent_offline", "no agent is connected"))
            return
        found = next(
            ((link, d) for link in links for d in link.devices if d.device_id == cmd.device_id),
            None,
        )
        if found is None:
            conn.send(_error(cmd.req_id, "no_device", "that device is not connected"))
            return
        link, device = found
        server_req = new_id()
        match cmd.op:
            case "list_patches":
                out: Any = proto.ListPatches(req_id=server_req, device_id=cmd.device_id)
            case "sync_patches":
                out = proto.SyncPatches(req_id=server_req, device_id=cmd.device_id)
            case "select_patch":
                patch_id = cmd.args.get("patch_id")
                if not isinstance(patch_id, str) or not patch_id:
                    conn.send(_error(cmd.req_id, "bad_request", "select_patch needs a patch_id"))
                    return
                # Key 1 of 2 (section 6.5): the server refuses by itself. Read fresh, every time.
                with Session(conn.engine) as db:
                    row = db.exec(
                        select(AgentDevice).where(
                            AgentDevice.session_id == link.session_id,
                            AgentDevice.driver == device.driver,
                            AgentDevice.device_id == device.device_id,
                        )
                    ).first()
                if row is None or not row.send_program_changes:
                    conn.send(
                        _error(
                            cmd.req_id,
                            "pc_disabled",
                            "Program Changes are off for this device in Settings",
                        )
                    )
                    return
                out = proto.SelectPatch(
                    req_id=server_req, device_id=cmd.device_id, patch_id=patch_id
                )
        link.pending[server_req] = (conn, cmd.req_id)
        link.send(proto.dump(out))

    # agent -> server ------------------------------------------------------------

    def handle_agent(self, link: AgentLink, message: Any) -> None:
        """Runs in a worker thread. A frame that is not valid protocol is dropped."""
        try:
            msg = proto.parse(message, allowed=proto.AGENT_SENDS)
        except proto.ProtocolError:
            return
        match msg:
            case proto.Ping():
                link.send(proto.dump(proto.Pong()))
            case proto.Devices():
                self._devices(link, msg)
            case proto.Input():
                # Only the claiming socket; with no claimant the press is dropped.
                target = self._claims.get(link.user_id)
                if target is not None:
                    target.send(proto.dump(msg))
            case proto.PatchCurrent():
                self.publish([link.user_id], proto.dump(msg))
            case proto.Progress():
                asker = link.pending.get(msg.req_id)
                if asker is not None:
                    asker[0].send(
                        proto.dump(
                            proto.AgentProgress(req_id=asker[1], done=msg.done, total=msg.total)
                        )
                    )
            case proto.Result():
                asker = link.pending.pop(msg.req_id, None)
                if asker is not None:
                    relayed = proto.AgentResult(
                        req_id=asker[1], ok=msg.ok, data=msg.data, error=msg.error
                    )
                    asker[0].send(proto.dump(relayed))

    def _devices(self, link: AgentLink, msg: proto.Devices) -> None:
        with Session(link.engine) as db:
            for d in msg.devices:
                row = db.exec(
                    select(AgentDevice).where(
                        AgentDevice.session_id == link.session_id,
                        AgentDevice.driver == d.driver,
                        AgentDevice.device_id == d.device_id,
                    )
                ).first()
                if row is None:  # a new device starts with Program Changes OFF
                    row = AgentDevice(
                        session_id=link.session_id,
                        driver=d.driver,
                        device_id=d.device_id,
                        send_program_changes=0,
                    )
                row.name = d.name
                db.add(row)
            db.commit()
        link.devices = list(msg.devices)
        self.publish_agent_status(link.user_id, link.engine)


class Hub(AgentRelay):
    def __init__(self) -> None:
        self.recheck_s: float = 5.0
        self._lock = threading.Lock()
        self._connections: list[Connection] = []
        self._init_agents()

    # registry -----------------------------------------------------------------

    def connect(self, conn: Connection) -> None:
        with self._lock:
            self._connections.append(conn)

    def disconnect(self, conn: Connection) -> None:
        with self._lock:
            if conn in self._connections:
                self._connections.remove(conn)
        self.release(conn)

    def connection_count(self) -> int:
        with self._lock:
            return len(self._connections)

    def _snapshot(self) -> list[Connection]:
        with self._lock:
            return list(self._connections)

    # publishing ---------------------------------------------------------------

    def publish(self, user_ids: Iterable[str], message: dict[str, Any]) -> None:
        """Send `message` to every socket of the given users (render_ready, agent relay)."""
        wanted = set(user_ids)
        for conn in self._snapshot():
            if conn.user_id in wanted:
                conn.send(message)

    def publish_setlist(self, event: setlist_ops.ChangeEvent) -> None:
        """Tell every *current* member's socket. Membership and session are read fresh
        for each socket, so an ex-member or a stranger gets nothing."""
        conns = self._snapshot()
        if not conns:
            return
        members: dict[Engine, tuple[set[str], str]] = {}
        for conn in conns:
            if conn.engine not in members:
                members[conn.engine] = _members_and_actor(conn.engine, event)
        for conn in conns:
            member_ids, actor_name = members[conn.engine]
            if conn.user_id not in member_ids:
                continue
            if not session_alive(conn.engine, conn.session_id):
                conn.send(CLOSE)
                continue
            conn.send(
                {
                    "type": "setlist_changed",
                    "setlist_id": event.setlist_id,
                    "version": event.version,
                    "kind": event.kind,
                    "actor_display_name": actor_name,
                    "summary": summarize(event.kind, event.payload),
                    "song_id": event.payload.get("song_id"),
                }
            )


def _members_and_actor(
    engine: Engine, event: setlist_ops.ChangeEvent
) -> tuple[set[str], str]:
    with Session(engine) as db:
        setlist = db.get(Setlist, event.setlist_id)
        if setlist is None:
            return set(), ""
        # A deleted setlist still tells its members that it went away.
        rows = db.exec(
            select(SetlistMember.user_id).where(SetlistMember.setlist_id == event.setlist_id)
        ).all()
        actor = db.get(User, event.actor_id)
        name = (actor.display_name or actor.email) if actor else ""
        return set(rows), name


hub = Hub()


def _on_change(event: setlist_ops.ChangeEvent) -> None:
    hub.publish_setlist(event)


def install() -> None:
    """Hang the hub on the post-commit seam once, however often this is imported."""
    if _on_change not in setlist_ops._post_commit:
        setlist_ops.add_post_commit(_on_change)


install()


def encode(message: Any) -> str:
    return json.dumps(message, separators=(",", ":"))

