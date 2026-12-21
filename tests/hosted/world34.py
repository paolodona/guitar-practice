"""Shared setup for the 3.4 / 3.6 tests: Ada owns the setlist and a song, Bea is a member,
Cat is a stranger. Each has their own client."""

from __future__ import annotations

import pytest
from sqlmodel import Session

from woodshed.hosted.db import models

API = "/api/v1/setlists"
SHA = "cd" * 32


@pytest.fixture
def world(engine, make_client, login):
    clients, ids = {}, {}
    for name in ("ada", "bea", "cat"):
        c = make_client()
        ids[name], _ = login(c, f"{name}@example.com")
        clients[name] = c
    with Session(engine) as db:
        db.add(models.AudioBlob(sha256=SHA, bytes=10, ext="wav", duration_s=100.0,
                                analysis_state="done"))
        db.flush()
        song = models.Song(owner_id=ids["ada"], title="Riff", blob_sha256=SHA,
                           recording_tuning="E standard")
        db.add(song)
        db.flush()
        sl = models.Setlist(owner_id=ids["ada"], name="Gig", tuning="Eb standard")
        db.add(sl)
        db.flush()
        db.add(models.SetlistMember(setlist_id=sl.id, user_id=ids["ada"], role="owner"))
        db.add(models.SetlistMember(setlist_id=sl.id, user_id=ids["bea"], role="member"))
        entry = models.SetlistEntry(setlist_id=sl.id, song_id=song.id, position=0,
                                    added_by=ids["ada"])
        db.add(entry)
        db.commit()
        out = {"c": clients, "ids": ids, "song": song.id, "sid": sl.id, "eid": entry.id,
               "engine": engine}
    return out


def entry_of(w, who: str) -> dict:
    r = w["c"][who].get(f"{API}/{w['sid']}")
    assert r.status_code == 200, r.text
    (e,) = r.json()["entries"]
    return e


def song_of(w, who: str) -> dict:
    r = w["c"][who].get(f"/api/v1/songs/{w['song']}", params={"setlist": w["sid"]})
    assert r.status_code == 200, r.text
    return r.json()
