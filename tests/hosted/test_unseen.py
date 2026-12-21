# ruff: noqa: F811
"""docs/09 tasks 3.5/3.6: `unseen_changes` on GET /setlists, the changes feed, `/seen`."""

from __future__ import annotations

from sqlmodel import Session
from world34 import API, world  # noqa: F401

from woodshed.hosted.db import models


def unseen(w, who):
    (row,) = w["c"][who].get(API).json()
    return row["unseen_changes"]


def owner_renames(w, name):
    return w["c"]["ada"].patch(f"{API}/{w['sid']}", json={"name": name})


def test_no_changes_means_an_empty_list(world) -> None:
    assert unseen(world, "bea") == []


def test_counts_other_peoples_changes_with_summaries(world) -> None:
    w = world
    owner_renames(w, "Gig 2")
    w["c"]["ada"].patch(f"{API}/{w['sid']}/entries/{w['eid']}",
                        json={"default_shift": 2, "confirm_affected": 1})
    got = unseen(w, "bea")
    assert [c["version"] for c in got] == [1, 2]
    assert [c["kind"] for c in got] == ["renamed", "defaults_changed"]
    assert all(c["summary"] and c["actor"]["display_name"] == "ada@example.com" for c in got)
    assert "Gig 2" in got[0]["summary"] and "Riff" in got[1]["summary"]


def test_my_own_changes_are_never_unseen(world) -> None:
    w = world
    owner_renames(w, "Gig 2")
    assert unseen(w, "ada") == []


def test_seen_clears_and_later_changes_reappear(world) -> None:
    w = world
    owner_renames(w, "A")
    r = w["c"]["bea"].post(f"{API}/{w['sid']}/seen", json={"version": 1})
    assert r.status_code == 200 and r.json()["last_seen_version"] == 1
    assert unseen(w, "bea") == []
    owner_renames(w, "B")
    assert [c["version"] for c in unseen(w, "bea")] == [2]


def test_seen_never_goes_backwards_or_past_the_current_version(world) -> None:
    w = world
    owner_renames(w, "A")
    owner_renames(w, "B")
    w["c"]["bea"].post(f"{API}/{w['sid']}/seen", json={"version": 99})
    with Session(w["engine"]) as db:
        assert db.get(models.SetlistMember, (w["sid"], w["ids"]["bea"])).last_seen_version == 2
    w["c"]["bea"].post(f"{API}/{w['sid']}/seen", json={"version": 1})
    with Session(w["engine"]) as db:
        assert db.get(models.SetlistMember, (w["sid"], w["ids"]["bea"])).last_seen_version == 2


def test_seen_is_per_member_and_members_only(world) -> None:
    w = world
    owner_renames(w, "A")
    assert w["c"]["cat"].post(f"{API}/{w['sid']}/seen", json={"version": 1}).status_code == 404
    w["c"]["ada"].post(f"{API}/{w['sid']}/seen", json={"version": 1})
    assert len(unseen(w, "bea")) == 1


def test_changes_feed(world) -> None:
    w = world
    owner_renames(w, "A")
    owner_renames(w, "B")
    r = w["c"]["bea"].get(f"{API}/{w['sid']}/changes", params={"since_version": 1})
    assert r.status_code == 200
    body = r.json()
    assert [c["version"] for c in body["changes"]] == [2] and body["version"] == 2
    assert {"kind", "summary", "actor", "created_at"} <= set(body["changes"][0])
    assert len(w["c"]["bea"].get(f"{API}/{w['sid']}/changes").json()["changes"]) == 2
    assert w["c"]["cat"].get(f"{API}/{w['sid']}/changes").status_code == 404
