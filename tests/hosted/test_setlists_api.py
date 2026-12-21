"""Setlist CRUD, entries and order (docs/09 task 3.1)."""

# ruff: noqa: E501
from __future__ import annotations

import pytest
from sqlmodel import Session, select

from woodshed.hosted import setlist_ops
from woodshed.hosted.db import models

API = "/api/v1/setlists"


@pytest.fixture
def world(engine, make_client, login):
    """Ada owns the setlist and three songs; Bea is a member; Cat is a stranger; Bea owns a song."""
    clients, ids = {}, {}
    for name in ("ada", "bea", "cat"):
        c = make_client()
        ids[name], _ = login(c, f"{name}@example.com")
        clients[name] = c
    songs = {}
    with Session(engine) as db:
        for title in ("one", "two", "three"):
            s = models.Song(owner_id=ids["ada"], title=title)
            db.add(s)
            db.flush()
            songs[title] = s.id
        bs = models.Song(owner_id=ids["bea"], title="beas")
        db.add(bs)
        db.flush()
        songs["beas"] = bs.id
        db.commit()
    r = clients["ada"].post(API, json={"name": "Gig", "tuning": "E standard"})
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    with Session(engine) as db:
        db.add(models.SetlistMember(setlist_id=sid, user_id=ids["bea"], role="member"))
        db.commit()
    return {"c": clients, "ids": ids, "songs": songs, "sid": sid, "engine": engine}


def _version(w) -> int:
    with Session(w["engine"]) as db:
        return db.get(models.Setlist, w["sid"]).version


def _add(w, title, **extra):
    body = {"song_id": w["songs"][title], "expected_version": _version(w), **extra}
    return w["c"]["ada"].post(f"{API}/{w['sid']}/entries", json=body)


def _changes(w):
    with Session(w["engine"]) as db:
        return list(db.exec(select(models.SetlistChange).order_by(models.SetlistChange.seq)))


def _titles(w, who="ada"):
    r = w["c"][who].get(f"{API}/{w['sid']}")
    assert r.status_code == 200, r.text
    return [e["title"] for e in r.json()["entries"]]


def test_create_makes_owner_member_and_lists(world) -> None:
    w = world
    body = w["c"]["ada"].get(API).json()
    assert [s["name"] for s in body] == ["Gig"]
    assert body[0]["role"] == "owner" and body[0]["member_count"] == 2
    assert w["c"]["bea"].get(API).json()[0]["role"] == "member"
    assert w["c"]["cat"].get(API).json() == []
    assert _changes(w) == []  # creating is not a change anyone must be told about


def test_signed_out_is_401(world, make_client) -> None:
    assert make_client().get(API).status_code == 401


def test_only_owner_mutates_member_and_stranger_get_404(world) -> None:
    w = world
    base = f"{API}/{w['sid']}"
    for who in ("bea", "cat"):
        c = w["c"][who]
        assert c.post(f"{base}/entries", json={"song_id": w["songs"]["one"], "expected_version": 0}).status_code == 404
        assert c.patch(base, json={"name": "x"}).status_code == 404
        assert c.put(f"{base}/order", json={"entry_ids": [], "expected_version": 0}).status_code == 404
        assert c.delete(base).status_code == 404
    assert w["c"]["cat"].get(base).status_code == 404
    assert w["c"]["bea"].get(base).status_code == 200  # a member can read
    assert _changes(w) == []


def test_add_entry_appends_bumps_version_and_logs_one_change(world) -> None:
    w = world
    assert _add(w, "one").status_code == 201
    r = _add(w, "two")
    assert r.status_code == 201
    assert _titles(w) == ["one", "two"] and _titles(w, "bea") == ["one", "two"]  # live for members
    assert _version(w) == 2
    ch = _changes(w)
    assert [(c.kind, c.version, c.actor_id) for c in ch] == [
        ("entry_added", 1, w["ids"]["ada"]), ("entry_added", 2, w["ids"]["ada"])]


def test_add_at_position_shifts_others(world) -> None:
    w = world
    _add(w, "one")
    _add(w, "two")
    assert _add(w, "three", position=0).status_code == 201
    assert _titles(w) == ["three", "one", "two"]


def test_add_with_defaults_and_validation(world) -> None:
    w = world
    r = _add(w, "one", default_shift=-2, default_tempo_pct=80, default_gain_db=3)
    e = r.json()
    assert (e["default_shift"], e["default_tempo_pct"], e["default_gain_db"]) == (-2, 80, 3)
    assert _add(w, "two", default_shift=7).status_code == 422


def test_add_someone_elses_song_is_400(world) -> None:
    w = world
    r = _add(w, "beas")
    assert r.status_code == 400
    assert r.json()["message"] == "you can only add your own songs"
    assert _version(w) == 0 and _changes(w) == []


def test_add_duplicate_live_song_is_409(world) -> None:
    w = world
    _add(w, "one")
    r = _add(w, "one")
    assert r.status_code == 409 and r.json()["error"] == "duplicate"


def test_stale_expected_version_is_409(world) -> None:
    w = world
    _add(w, "one")
    r = w["c"]["ada"].post(f"{API}/{w['sid']}/entries",
                           json={"song_id": w["songs"]["two"], "expected_version": 0})
    assert r.status_code == 409 and r.json() == {"error": "stale", "version": 1}
    assert _titles(w) == ["one"]


def test_reorder_is_a_permutation(world) -> None:
    w = world
    ids = [_add(w, t).json()["id"] for t in ("one", "two", "three")]
    base = f"{API}/{w['sid']}/order"
    ada = w["c"]["ada"]
    v = _version(w)
    assert ada.put(base, json={"entry_ids": ids[:2], "expected_version": v}).status_code == 400
    assert ada.put(base, json={"entry_ids": ids + ["nope"], "expected_version": v}).status_code == 400
    assert ada.put(base, json={"entry_ids": ids[:2] + [ids[0]], "expected_version": v}).status_code == 400
    assert _version(w) == v
    r = ada.put(base, json={"entry_ids": [ids[2], ids[0], ids[1]], "expected_version": v})
    assert r.status_code == 200, r.text
    assert _titles(w) == ["three", "one", "two"]
    assert _changes(w)[-1].kind == "reordered" and _version(w) == v + 1
    assert ada.put(base, json={"entry_ids": ids, "expected_version": v}).status_code == 409  # stale


def test_remove_soft_deletes_and_readd_keeps_overrides(world) -> None:
    w = world
    eid = _add(w, "one").json()["id"]
    _add(w, "two")
    with Session(w["engine"]) as db:
        db.add(models.UserEntryOverride(user_id=w["ids"]["bea"], setlist_id=w["sid"],
                                        song_id=w["songs"]["one"], shift=3))
        db.commit()
    r = w["c"]["ada"].request("DELETE", f"{API}/{w['sid']}/entries/{eid}",
                              json={"confirm_affected": 1})
    assert r.status_code == 200, r.text
    assert _titles(w) == ["two"]
    with Session(w["engine"]) as db:
        row = db.get(models.SetlistEntry, eid)
        assert row is not None and row.removed_at is not None  # soft
    assert _changes(w)[-1].kind == "entry_removed" and _changes(w)[-1].affected_members == 1
    assert _add(w, "one").status_code == 201  # re-add allowed (partial unique index)
    assert _titles(w) == ["two", "one"]
    with Session(w["engine"]) as db:
        ov = db.get(models.UserEntryOverride, (w["ids"]["bea"], w["sid"], w["songs"]["one"]))
        assert ov is not None and ov.shift == 3
        assert db.get(models.SetlistEntry, eid).removed_at is not None  # old row untouched


def test_patch_entry_defaults(world) -> None:
    w = world
    eid = _add(w, "one", default_shift=1).json()["id"]
    url = f"{API}/{w['sid']}/entries/{eid}"
    r = w["c"]["ada"].request("PATCH", url, json={"default_shift": 2, "confirm_affected": 1})
    assert r.status_code == 200 and r.json()["default_shift"] == 2
    ch = _changes(w)[-1]
    assert ch.kind == "defaults_changed" and ch.affected_members == 1
    # null clears
    r = w["c"]["ada"].request("PATCH", url, json={"default_shift": None, "confirm_affected": 1})
    assert r.json()["default_shift"] is None and r.json()["default_tempo_pct"] is None
    assert w["c"]["ada"].patch(url, json={"default_gain_db": 99}).status_code == 422


def test_patch_metadata_and_stale(world) -> None:
    w = world
    ada = w["c"]["ada"]
    r = ada.patch(f"{API}/{w['sid']}", json={"name": "Gig 2", "venue": "Pub"})
    assert r.status_code == 200 and r.json()["name"] == "Gig 2"
    ch = _changes(w)
    assert [c.kind for c in ch] == ["renamed"] and ch[0].affected_members == 0
    assert ada.patch(f"{API}/{w['sid']}", json={"name": "x", "expected_version": 0}).status_code == 409
    assert ada.patch(f"{API}/{w['sid']}", json={"name": ""}).status_code == 422


def test_delete_setlist_soft_deletes(world) -> None:
    w = world
    r = w["c"]["ada"].request("DELETE", f"{API}/{w['sid']}", json={"confirm_affected": 1})
    assert r.status_code == 200, r.text
    assert w["c"]["ada"].get(f"{API}/{w['sid']}").status_code == 404
    assert w["c"]["bea"].get(f"{API}/{w['sid']}").status_code == 404
    assert _changes(w)[-1].kind == "deleted"
    with Session(w["engine"]) as db:
        assert db.get(models.Setlist, w["sid"]).deleted_at is not None


def test_failed_mutation_leaves_no_trace(world) -> None:
    """One transaction: if the change-log write fails, the entry and the version roll back."""
    w = world

    def boom(*_a, **_k):
        raise RuntimeError("log write failed")

    original = setlist_ops.models.SetlistChange
    setlist_ops.models.SetlistChange = boom
    try:
        with pytest.raises(RuntimeError):
            _add(w, "one")
    finally:
        setlist_ops.models.SetlistChange = original
    assert _titles(w) == [] and _version(w) == 0


def test_post_commit_hook_fires_after_commit(world) -> None:
    w = world
    seen = []
    token = setlist_ops.add_post_commit(lambda ev: seen.append((ev.kind, ev.version, ev.setlist_id)))
    try:
        _add(w, "one")
    finally:
        setlist_ops.remove_post_commit(token)
    assert seen == [("entry_added", 1, w["sid"])]
