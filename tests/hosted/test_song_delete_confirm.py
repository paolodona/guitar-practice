# ruff: noqa: E501
"""DELETE /songs/{id} on the confirm protocol (docs/09 task 3.3) and `song_id` on the
setlist-change payloads and the live `setlist_changed` message."""

from __future__ import annotations

import json

import pytest
from sqlmodel import Session, select

from woodshed.hosted import live
from woodshed.hosted.db import models

SONGS = "/api/v1/songs"
API = "/api/v1/setlists"
WS = "/api/v1/live"
ORIGIN = {"Origin": "https://practice.test"}


@pytest.fixture
def world(engine, make_client, login):
    """Ada owns a song in two setlists; Bea and Cat are members of the first, Cat of both."""
    clients, ids = {}, {}
    for name in ("ada", "bea", "cat"):
        c = make_client()
        ids[name], _ = login(c, f"{name}@example.com")
        clients[name] = c
    with Session(engine) as db:
        song = models.Song(owner_id=ids["ada"], title="Solo Song")
        db.add(song)
        db.commit()
        song_id = song.id
    sids = []
    for name in ("Gig", "Duo"):
        sid = clients["ada"].post(API, json={"name": name}).json()["id"]
        r = clients["ada"].post(f"{API}/{sid}/entries",
                                json={"song_id": song_id, "expected_version": 0})
        assert r.status_code == 201, r.text
        sids.append(sid)
    with Session(engine) as db:
        for sid, who in ((sids[0], "bea"), (sids[0], "cat"), (sids[1], "cat")):
            db.add(models.SetlistMember(setlist_id=sid, user_id=ids[who], role="member"))
        db.commit()
    return {"c": clients, "ids": ids, "song": song_id, "sids": sids, "engine": engine}


def _deleted(w) -> bool:
    with Session(w["engine"]) as db:
        return db.get(models.Song, w["song"]).deleted_at is not None


def _changes(w, sid):
    with Session(w["engine"]) as db:
        return list(db.exec(select(models.SetlistChange).where(
            models.SetlistChange.setlist_id == sid).order_by(models.SetlistChange.seq)))


def _delete(w, who="ada", **body):
    return w["c"][who].request("DELETE", f"{SONGS}/{w['song']}", json=body or None)


def test_unconfirmed_delete_is_409_confirm_and_writes_nothing(world) -> None:
    w = world
    r = _delete(w)
    assert r.status_code == 409
    assert r.json() == {"error": "confirm", "affected": 2, "names": ["bea@example.com", "cat@example.com"],
                        "message": "Deleting 'Solo Song' removes it for 2 people"}
    assert not _deleted(w)
    assert [c.kind for c in _changes(w, w["sids"][0])] == ["entry_added"]


def test_wrong_count_is_refused_again(world) -> None:
    r = _delete(world, confirm_affected=1)
    assert r.status_code == 409 and r.json()["affected"] == 2
    assert not _deleted(world)


def test_matching_count_deletes_and_records_one_change_per_affected_setlist(world) -> None:
    w = world
    r = _delete(w, confirm_affected=2)
    assert r.status_code == 204, r.text
    assert _deleted(w)
    for sid, members in ((w["sids"][0], 2), (w["sids"][1], 1)):
        last = _changes(w, sid)[-1]
        assert last.kind == "entry_removed" and last.version == 2
        assert last.affected_members == members
        payload = json.loads(last.payload_json)
        assert payload["song_id"] == w["song"] and "Solo Song" in payload["title"]
    feed = w["c"]["bea"].get(f"{API}/{w['sids'][0]}/changes").json()["changes"]
    assert "Solo Song" in feed[-1]["summary"]


def test_only_the_owner_may_delete(world) -> None:
    assert _delete(world, who="bea", confirm_affected=2).status_code == 404
    assert not _deleted(world)


def test_zero_affected_needs_no_confirm_and_no_body(engine, make_client, login) -> None:
    c = make_client()
    uid, _ = login(c, "solo@example.com")
    with Session(engine) as db:
        s = models.Song(owner_id=uid, title="Mine")
        db.add(s)
        db.commit()
        sid = s.id
    assert c.delete(f"{SONGS}/{sid}").status_code == 204


def test_an_owner_only_setlist_gets_no_change_row(world) -> None:
    w = world
    with Session(w["engine"]) as db:  # Cat leaves Duo: it is owner-only now
        db.delete(db.get(models.SetlistMember, (w["sids"][1], w["ids"]["cat"])))
        db.commit()
    assert _delete(w, confirm_affected=2).status_code == 204
    assert [c.kind for c in _changes(w, w["sids"][1])] == ["entry_added"]


def test_member_changes_carry_song_id(world) -> None:
    w = world
    sid = w["sids"][0]
    eid = w["c"]["ada"].get(f"{API}/{sid}").json()["entries"][0]["id"]
    r = w["c"]["ada"].patch(f"{API}/{sid}/entries/{eid}",
                            json={"default_shift": 2, "confirm_affected": 2})
    assert r.status_code == 200, r.text
    last = _changes(w, sid)[-1]
    assert last.kind == "defaults_changed"
    assert json.loads(last.payload_json)["song_id"] == w["song"]
    feed = w["c"]["bea"].get(f"{API}/{sid}/changes").json()["changes"]
    assert [c["payload"]["song_id"] for c in feed] == [w["song"], w["song"]]


def test_live_message_carries_song_id_for_song_changes_and_null_otherwise(world, monkeypatch) -> None:
    monkeypatch.setattr(live.hub, "recheck_s", 0.3)
    w = world
    sid = w["sids"][0]
    with w["c"]["bea"].websocket_connect(WS, headers=ORIGIN) as ws:
        assert ws.receive_json()["type"] == "agent"
        r = w["c"]["ada"].patch(f"{API}/{sid}", json={"name": "Gig 2"})
        assert r.status_code == 200, r.text
        assert ws.receive_json()["song_id"] is None
        assert _delete(w, confirm_affected=2).status_code == 204
        msg = ws.receive_json()
    assert msg["type"] == "setlist_changed" and msg["kind"] == "entry_removed"
    assert msg["setlist_id"] == sid and msg["song_id"] == w["song"]
    assert "Solo Song" in msg["summary"]
