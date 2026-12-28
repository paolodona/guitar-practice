"""`/set.json`: the band's setlist as data, for comparing with rambass-live's copy."""

from __future__ import annotations

from sqlmodel import Session

from woodshed.hosted.db import models


def _world(engine, make_client, login):
    ada = make_client()
    ada_id, _ = login(ada, "ada@example.com")
    bea_id, _ = login(make_client(), "bea@example.com")
    with Session(engine) as db:
        setlist = models.Setlist(owner_id=ada_id, name="RambaSS", tuning="D standard",
                                 notes="private note", created_at="2026-01-01T00:00:00+00:00")
        copy = models.Setlist(owner_id=bea_id, name="RambaSS",
                              created_at="2026-02-01T00:00:00+00:00")
        db.add(setlist)
        db.add(copy)
        db.flush()
        for position, (slug, default, mine) in enumerate(
                [("manlio", None, None), ("superman", 0, -2), ("tonno", -3, None)]):
            song = models.Song(owner_id=ada_id, legacy_slug=slug, title=slug.title(),
                               recording_tuning="Eb standard", tempo_bpm=120.0)
            db.add(song)
            db.flush()
            db.add(models.SetlistEntry(setlist_id=setlist.id, song_id=song.id,
                                       position=2 - position, default_shift=default,
                                       added_by=ada_id))
            if mine is not None:
                db.add(models.UserEntryOverride(user_id=ada_id, setlist_id=setlist.id,
                                                song_id=song.id, shift=mine))
        db.commit()


def test_anyone_can_read_the_band_set_as_its_owner_plays_it(engine, make_client, login):
    _world(engine, make_client, login)

    response = make_client().get("/set.json")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    data = response.json()
    assert (data["format"], data["source"], data["setlist"]) == (
        "rambass-set/1", "practice", "RambaSS")
    assert [(s["position"], s["slug"], s["shift"], s["shift_from"]) for s in data["songs"]] == [
        (1, "tonno", -3, "entry"), (2, "superman", -2, "override"), (3, "manlio", -1, "derived")]
    manlio = data["songs"][2]
    assert (manlio["gig_tuning"], manlio["recording_tuning"], manlio["bpm"]) == (-2, -1, 120.0)
    assert "private note" not in response.text and "example.com" not in response.text


def test_only_the_named_setlist_is_published(engine, make_client, login):
    _world(engine, make_client, login)
    assert make_client(public_setlist="Something else").get("/set.json").status_code == 404
    assert make_client(public_setlist="").get("/set.json").status_code == 404
