"""The confirm protocol (docs/09 task 3.3): 409 {"error":"confirm",...} until the body's
`confirm_affected` equals the current count."""

# ruff: noqa: E501
from __future__ import annotations

import pytest
from sqlmodel import Session

from woodshed.hosted import confirm
from woodshed.hosted.db import models
from woodshed.hosted.errors import ApiError

API = "/api/v1/setlists"


@pytest.fixture
def world(engine, make_client, login):
    clients, ids = {}, {}
    for name in ("ada", "bea", "cat", "dan"):
        c = make_client()
        ids[name], _ = login(c, f"{name}@example.com")
        clients[name] = c
    with Session(engine) as db:
        s = models.Song(owner_id=ids["ada"], title="Solo Song")
        db.add(s)
        db.flush()
        song = s.id
        db.commit()
    sid = clients["ada"].post(API, json={"name": "Gig"}).json()["id"]
    eid = clients["ada"].post(f"{API}/{sid}/entries",
                              json={"song_id": song, "expected_version": 0}).json()["id"]
    return {"c": clients, "ids": ids, "song": song, "sid": sid, "eid": eid, "engine": engine}


def _join(w, who) -> None:
    with Session(w["engine"]) as db:
        db.add(models.SetlistMember(setlist_id=w["sid"], user_id=w["ids"][who], role="member"))
        db.commit()


def _remove(w, **body):
    return w["c"]["ada"].request("DELETE", f"{API}/{w['sid']}/entries/{w['eid']}", json=body)


def test_zero_affected_needs_no_confirm(world) -> None:
    r = _remove(world)  # only the owner is a member: nobody else is affected
    assert r.status_code == 200, r.text


def test_missing_count_gets_409_with_names_and_message(world) -> None:
    w = world
    _join(w, "bea")
    _join(w, "cat")
    r = _remove(w)
    assert r.status_code == 409
    assert r.json() == {"error": "confirm", "affected": 2, "names": ["bea@example.com", "cat@example.com"],
                        "message": "Removing 'Solo Song' affects 2 people"}
    assert w["c"]["ada"].get(f"{API}/{w['sid']}").json()["entries"]  # nothing happened


def test_singular_message(world) -> None:
    w = world
    _join(w, "bea")
    assert _remove(w).json()["message"] == "Removing 'Solo Song' affects 1 person"


def test_matching_count_passes(world) -> None:
    w = world
    _join(w, "bea")
    _join(w, "cat")
    assert _remove(w, confirm_affected=2).status_code == 200


def test_stale_count_after_someone_joins(world) -> None:
    w = world
    _join(w, "bea")
    _join(w, "cat")  # dialog showed 1 ... then Cat joined
    r = _remove(w, confirm_affected=1)
    assert r.status_code == 409 and r.json()["affected"] == 2
    assert _remove(w, confirm_affected=r.json()["affected"]).status_code == 200


def test_names_capped_at_five(world) -> None:
    w = world
    with Session(w["engine"]) as db:
        for i in range(7):
            u = models.User(google_sub=f"x{i}", email=f"m{i}@example.com", display_name=f"M{i}")
            db.add(u)
            db.flush()
            db.add(models.SetlistMember(setlist_id=w["sid"], user_id=u.id, role="member"))
        db.commit()
    body = _remove(w).json()
    assert body["affected"] == 7 and len(body["names"]) == 5


def test_default_change_counts_only_members_without_an_override(world) -> None:
    w = world
    _join(w, "bea")
    _join(w, "cat")
    with Session(w["engine"]) as db:
        db.add(models.UserEntryOverride(user_id=w["ids"]["bea"], setlist_id=w["sid"],
                                        song_id=w["song"], shift=2))
        # Cat overrides a *different* field only, so a shift change still reaches Cat.
        db.add(models.UserEntryOverride(user_id=w["ids"]["cat"], setlist_id=w["sid"],
                                        song_id=w["song"], gain_db=1.0))
        db.commit()
    url = f"{API}/{w['sid']}/entries/{w['eid']}"
    r = w["c"]["ada"].request("PATCH", url, json={"default_shift": 1})
    assert r.status_code == 409 and r.json()["affected"] == 1
    assert r.json()["names"] == ["cat@example.com"]
    assert w["c"]["ada"].request("PATCH", url, json={"default_shift": 1, "confirm_affected": 1}).status_code == 200


def test_default_change_nobody_affected_needs_no_confirm(world) -> None:
    w = world
    _join(w, "bea")
    with Session(w["engine"]) as db:
        db.add(models.UserEntryOverride(user_id=w["ids"]["bea"], setlist_id=w["sid"],
                                        song_id=w["song"], shift=2))
        db.commit()
    url = f"{API}/{w['sid']}/entries/{w['eid']}"
    assert w["c"]["ada"].request("PATCH", url, json={"default_shift": 1}).status_code == 200


def test_tuning_change_and_setlist_delete_need_confirm(world) -> None:
    w = world
    _join(w, "bea")
    ada, base = w["c"]["ada"], f"{API}/{w['sid']}"
    assert ada.patch(base, json={"name": "Renamed"}).status_code == 200  # not destructive
    r = ada.patch(base, json={"tuning": "Eb standard"})
    assert r.status_code == 409 and r.json()["affected"] == 1
    assert ada.patch(base, json={"tuning": "Eb standard", "confirm_affected": 1}).status_code == 200
    r = ada.request("DELETE", base, json={})
    assert r.status_code == 409 and "Deleting 'Renamed'" in r.json()["message"]
    assert ada.request("DELETE", base, json={"confirm_affected": 1}).status_code == 200


def test_the_actor_is_never_counted(world) -> None:
    w = world
    _join(w, "bea")
    with Session(w["engine"]) as db:
        setlist = db.get(models.Setlist, w["sid"])
        owner = db.get(models.User, w["ids"]["ada"])
        assert [u.email for u in confirm.other_members(db, setlist.id, owner.id)] == ["bea@example.com"]


def test_song_delete_audience_counts_members_of_setlists_using_it(world) -> None:
    w = world
    _join(w, "bea")
    with Session(w["engine"]) as db:
        song = db.get(models.Song, w["song"])
        people = confirm.song_delete_audience(db, song, w["ids"]["ada"])
        assert [u.email for u in people] == ["bea@example.com"]


def test_member_removal_audience_is_that_member(world) -> None:
    w = world
    _join(w, "bea")
    with Session(w["engine"]) as db:
        assert [u.email for u in confirm.member_removal_audience(db, w["sid"], w["ids"]["bea"], w["ids"]["ada"])] == ["bea@example.com"]
        assert confirm.member_removal_audience(db, w["sid"], w["ids"]["ada"], w["ids"]["ada"]) == []


def test_require_confirm_unit() -> None:
    people = [models.User(google_sub="a", email="a@x", display_name="A")]
    with pytest.raises(ApiError) as e:
        confirm.require_confirm(people, None, "Removing 'X'")
    assert e.value.status == 409 and e.value.body["affected"] == 1
    assert confirm.require_confirm(people, 1, "Removing 'X'") == 1
    assert confirm.require_confirm([], None, "Removing 'X'") == 0
