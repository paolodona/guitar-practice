"""The live hub (docs/09 task 3.5): setlist changes reach every current member's socket,
after the commit, and nobody else's."""

from __future__ import annotations

import contextlib

import pytest
from sqlmodel import Session, delete
from starlette.websockets import WebSocketDisconnect

from woodshed.hosted import live
from woodshed.hosted.db import models

API = "/api/v1/setlists"
WS = "/api/v1/live"
ORIGIN = {"Origin": "https://practice.test"}


@pytest.fixture(autouse=True)
def fast_recheck(monkeypatch):
    monkeypatch.setattr(live.hub, "recheck_s", 0.3)


@pytest.fixture
def world(engine, make_client, login):
    """Ada owns a setlist with one song entry; Bea is a member; Cat is a stranger."""
    clients, ids = {}, {}
    for name in ("ada", "bea", "cat"):
        c = make_client()
        ids[name], _ = login(c, f"{name}@example.com")
        clients[name] = c
    with Session(engine) as db:
        song = models.Song(owner_id=ids["ada"], title="one")
        db.add(song)
        db.commit()
        song_id = song.id
    sid = clients["ada"].post(API, json={"name": "Gig"}).json()["id"]
    with Session(engine) as db:
        db.add(models.SetlistMember(setlist_id=sid, user_id=ids["bea"], role="member"))
        db.commit()
    body = {"song_id": song_id, "expected_version": 0}
    r = clients["ada"].post(f"{API}/{sid}/entries", json=body)
    assert r.status_code == 201, r.text
    return {"c": clients, "ids": ids, "sid": sid, "eid": r.json()["id"], "engine": engine}


def _remove(w):
    r = w["c"]["ada"].request(
        "DELETE", f"{API}/{w['sid']}/entries/{w['eid']}", json={"confirm_affected": 1}
    )
    assert r.status_code == 200, r.text


@contextlib.contextmanager
def _open(client, headers=ORIGIN):
    """A live socket, past the `agent` status frame every connect now starts with."""
    with client.websocket_connect(WS, headers=headers) as ws:
        assert ws.receive_json()["type"] == "agent"
        yield ws


def _next_is_pong(ws) -> None:
    """Nothing was queued ahead of this: pongs travel the same queue as events."""
    ws.send_json({"type": "ping"})
    assert ws.receive_json() == {"type": "pong"}


def test_member_receives_the_owners_entry_removed(world) -> None:
    w = world
    with _open(w["c"]["bea"]) as ws:
        _remove(w)
        msg = ws.receive_json()
    assert msg["type"] == "setlist_changed"
    assert msg["setlist_id"] == w["sid"]
    assert msg["kind"] == "entry_removed"
    assert msg["version"] == 2
    assert msg["actor_display_name"] == "ada@example.com"
    assert "one" in msg["summary"]


def test_the_actors_own_other_tab_hears_it_too(world) -> None:
    w = world
    with _open(w["c"]["ada"]) as ws:
        _remove(w)
        assert ws.receive_json()["kind"] == "entry_removed"


def test_a_stranger_receives_nothing(world) -> None:
    w = world
    with _open(w["c"]["cat"]) as cat:
        with _open(w["c"]["bea"]) as bea:
            _remove(w)
            assert bea.receive_json()["kind"] == "entry_removed"
        _next_is_pong(cat)


def test_a_member_who_left_stops_receiving(world) -> None:
    w = world
    with _open(w["c"]["bea"]) as ws:
        _next_is_pong(ws)  # connected as a member
        with Session(w["engine"]) as db:
            db.exec(delete(models.SetlistMember).where(
                models.SetlistMember.user_id == w["ids"]["bea"]))  # type: ignore[call-overload]
            db.commit()
        r = w["c"]["ada"].request(
            "DELETE", f"{API}/{w['sid']}/entries/{w['eid']}", json={"confirm_affected": 0}
        )
        assert r.status_code == 200, r.text
        _next_is_pong(ws)


def test_the_event_is_published_after_the_commit(world) -> None:
    w = world
    seen: list[int] = []

    def probe(event) -> None:
        with Session(w["engine"]) as db:  # a second connection sees committed rows only
            seen.append(db.get(models.Setlist, event.setlist_id).version)

    from woodshed.hosted import setlist_ops

    setlist_ops.add_post_commit(probe)
    try:
        _remove(w)
    finally:
        setlist_ops.remove_post_commit(probe)
    assert seen == [2]


def test_socket_closes_on_logout(world) -> None:
    w = world
    with _open(w["c"]["bea"]) as ws:
        _next_is_pong(ws)
        assert w["c"]["bea"].post("/api/v1/auth/logout", headers=ORIGIN).status_code == 204
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_socket_closes_when_the_session_is_revoked(world) -> None:
    w = world
    with _open(w["c"]["bea"]) as ws:
        _next_is_pong(ws)
        with Session(w["engine"]) as db:
            db.exec(delete(models.AuthSession).where(  # type: ignore[call-overload]
                models.AuthSession.user_id == w["ids"]["bea"]))
            db.commit()
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_signed_out_connect_is_refused(world, make_client) -> None:
    with pytest.raises(WebSocketDisconnect):
        with make_client().websocket_connect(WS, headers=ORIGIN):
            pass


def test_an_agent_token_in_the_cookie_is_refused(world, make_client, login) -> None:
    from woodshed.hosted.auth.google import COOKIE_NAME

    c = make_client()
    _, token = login(c, "dev@example.com", kind="agent")
    c.cookies.set(COOKIE_NAME, token)
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect(WS, headers=ORIGIN):
            pass


@pytest.mark.parametrize("origin", ["https://evil.example", "https://practice.test.evil.example"])
def test_a_foreign_origin_is_refused(world, origin) -> None:
    with pytest.raises(WebSocketDisconnect):
        with world["c"]["bea"].websocket_connect(WS, headers={"Origin": origin}):
            pass


def test_no_origin_header_with_the_cookie_connects(world) -> None:
    with _open(world["c"]["bea"], headers={}) as ws:
        _next_is_pong(ws)


def test_a_disconnected_socket_is_forgotten(world) -> None:
    with _open(world["c"]["bea"]) as ws:
        _next_is_pong(ws)
        assert live.hub.connection_count() == 1
    _remove(world)  # publishing to nobody must not raise
    assert live.hub.connection_count() == 0
