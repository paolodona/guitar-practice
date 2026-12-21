# ruff: noqa: F811
"""docs/09 task 3.6 (backend): members list, leave, owner removes a member."""

from __future__ import annotations

import json

from sqlmodel import Session, select
from world34 import API, song_of, world  # noqa: F401

from woodshed.hosted.db import models


def members(w, who="ada"):
    return w["c"][who].get(f"{API}/{w['sid']}/members")


def delete(w, who, uid, **body):
    return w["c"][who].request("DELETE", f"{API}/{w['sid']}/members/{uid}", json=body)


def changes(w):
    with Session(w["engine"]) as db:
        return list(db.exec(select(models.SetlistChange).order_by(models.SetlistChange.seq)))


def test_members_list_for_members_only(world) -> None:
    w = world
    r = members(w, "bea")
    assert r.status_code == 200
    rows = {m["user_id"]: m for m in r.json()}
    assert rows[w["ids"]["ada"]]["role"] == "owner"
    assert rows[w["ids"]["bea"]]["role"] == "member"
    assert rows[w["ids"]["bea"]]["display_name"] == "bea@example.com"
    assert members(w, "cat").status_code == 404


def test_member_leaves_and_appends_member_left(world) -> None:
    w = world
    r = delete(w, "bea", w["ids"]["bea"])
    assert r.status_code == 200, r.text
    (c,) = changes(w)
    assert c.kind == "member_left" and c.actor_id == w["ids"]["bea"] and c.version == 1
    assert json.loads(c.payload_json)["user_id"] == w["ids"]["bea"]
    assert w["c"]["bea"].get(f"{API}/{w['sid']}").status_code == 404
    assert w["c"]["bea"].get(f"/api/v1/songs/{w['song']}").status_code == 404  # access closed


def test_owner_cannot_leave_without_deleting(world) -> None:
    w = world
    r = delete(w, "ada", w["ids"]["ada"])
    assert r.status_code == 400 and r.json()["error"] == "owner_cannot_leave"
    assert changes(w) == []
    assert members(w).status_code == 200


def test_owner_removal_goes_through_the_confirm_protocol(world) -> None:
    w = world
    r = delete(w, "ada", w["ids"]["bea"])
    assert r.status_code == 409 and r.json()["error"] == "confirm"
    assert r.json()["affected"] == 1 and r.json()["names"] == ["bea@example.com"]
    assert changes(w) == []
    assert delete(w, "ada", w["ids"]["bea"], confirm_affected=0).status_code == 409
    ok = delete(w, "ada", w["ids"]["bea"], confirm_affected=1)
    assert ok.status_code == 200, ok.text
    (c,) = changes(w)
    assert c.kind == "member_removed" and c.actor_id == w["ids"]["ada"] and c.affected_members == 1
    assert w["c"]["bea"].get(f"{API}/{w['sid']}").status_code == 404


def test_members_and_strangers_cannot_remove_others(world) -> None:
    w = world
    assert delete(w, "bea", w["ids"]["ada"]).status_code == 404
    assert delete(w, "cat", w["ids"]["bea"], confirm_affected=1).status_code == 404
    assert delete(w, "ada", w["ids"]["cat"], confirm_affected=1).status_code == 404  # not a member
    assert changes(w) == []


def test_stale_expected_version_is_409(world) -> None:
    w = world
    r = delete(w, "ada", w["ids"]["bea"], confirm_affected=1, expected_version=9)
    assert r.status_code == 409 and r.json()["error"] == "stale"


def test_override_row_is_kept_so_rejoining_restores_it(world) -> None:
    w = world
    w["c"]["bea"].put(f"{API}/{w['sid']}/my-overrides/{w['song']}", json={"shift": 3})
    delete(w, "bea", w["ids"]["bea"])
    with Session(w["engine"]) as db:
        db.add(models.SetlistMember(setlist_id=w["sid"], user_id=w["ids"]["bea"], role="member"))
        db.commit()
    assert song_of(w, "bea")["shift"] == {"value": 3, "source": "override"}
