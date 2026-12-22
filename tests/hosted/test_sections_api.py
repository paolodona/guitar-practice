"""Sections and cues router (docs/09 task 2.5): per-user spans in SOURCE seconds."""

from __future__ import annotations

import pytest
from sqlmodel import Session, select

from woodshed.hosted.db import models

DURATION = 200.0


@pytest.fixture
def world(engine, make_client, login):
    """Ada owns a song; Bea is a stranger. `client_for(email)` is a signed-in client."""
    with Session(engine) as db:
        db.add(models.AudioBlob(sha256="ab" * 32, bytes=1, ext="flac", duration_s=DURATION))
        db.commit()

    def client_for(email: str):
        c = make_client()
        uid, _ = login(c, email)
        return c, uid

    ada, ada_id = client_for("ada@example.com")
    bea, bea_id = client_for("bea@example.com")
    with Session(engine) as db:
        song = models.Song(owner_id=ada_id, title="Solo Song", blob_sha256="ab" * 32,
                           recording_tuning="E standard")
        db.add(song)
        db.commit()
        song_id = song.id
    return {"ada": ada, "bea": bea, "ada_id": ada_id, "bea_id": bea_id, "song": song_id,
            "engine": engine}


def _put(client, song, key, start, end, **extra):
    return client.put(
        f"/api/v1/songs/{song}/sections/{key}",
        json={"name": extra.pop("name", key), "start_s": start, "end_s": end, **extra},
    )


def _full(client, song):
    return _put(client, song, "whole", 0.0, DURATION, full_song=True,
                counts_toward_readiness=False, name="Whole song")


def test_create_returns_my_sections_with_lanes_and_ancestors(world) -> None:
    ada, song = world["ada"], world["song"]
    r = _put(ada, song, "solo", 10.0, 50.0, snapped="bar", target_speed=100.0)
    assert r.status_code == 200, r.text
    r = _put(ada, song, "lick", 20.0, 30.0)
    body = r.json()
    by_id = {s["id"]: s for s in body["sections"]}
    assert set(by_id) == {"solo", "lick"}
    assert by_id["solo"]["lane"] == 0 and by_id["lick"]["lane"] == 1
    assert by_id["lick"]["ancestors"] == ["solo"]
    assert by_id["solo"]["ancestors"] == []
    assert by_id["solo"]["start_s"] == 10.0 and by_id["solo"]["end_s"] == 50.0  # source seconds


def test_target_and_start_may_sit_above_100_up_to_140(world) -> None:
    """Paolo, 2026-12-22: practise a solo or a song faster than the record. 140% is the app's
    ceiling (web/ladder.js MAX_SPEED_PCT), inside the render grid's 150%."""
    ada, song = world["ada"], world["song"]
    r = _put(ada, song, "fast", 10.0, 50.0, target_speed=140.0, start_speed=105.0)
    assert r.status_code == 200, r.text
    row = {s["id"]: s for s in r.json()["sections"]}["fast"]
    assert row["target_speed"] == 140.0 and row["start_speed"] == 105.0
    for bad in ({"target_speed": 145.0}, {"target_speed": 0.0}, {"start_speed": 150.0}):
        assert _put(ada, song, "fast", 10.0, 50.0, **bad).status_code == 422, bad
    with Session(world["engine"]) as db:
        stored = db.exec(select(models.Section).where(models.Section.key == "fast")).one()
        assert stored.target_speed == 140.0


def test_overlap_is_allowed_and_update_replaces_in_place(world) -> None:
    ada, song = world["ada"], world["song"]
    assert _put(ada, song, "a", 10.0, 30.0).status_code == 200
    assert _put(ada, song, "b", 20.0, 40.0).status_code == 200  # partial overlap: fine
    r = _put(ada, song, "a", 10.0, 35.0, name="A renamed", notes="n")
    assert r.status_code == 200
    rows = {s["id"]: s for s in r.json()["sections"]}
    assert len(rows) == 2 and rows["a"]["end_s"] == 35.0 and rows["a"]["name"] == "A renamed"
    assert rows["a"]["notes"] == "n"


def test_exact_duplicate_span_is_400_and_stores_nothing(world) -> None:
    ada, song = world["ada"], world["song"]
    assert _put(ada, song, "a", 10.0, 30.0).status_code == 200
    r = _put(ada, song, "b", 10.0, 30.0)
    assert r.status_code == 400
    assert "duplicate" in r.json()["error"]
    with Session(world["engine"]) as db:
        keys = db.exec(select(models.Section.key).where(models.Section.song_id == song)).all()
    assert keys == ["a"]


def test_updating_a_section_to_its_own_span_is_not_a_duplicate(world) -> None:
    ada, song = world["ada"], world["song"]
    _put(ada, song, "a", 10.0, 30.0)
    assert _put(ada, song, "a", 10.0, 30.0, name="again").status_code == 200


@pytest.mark.parametrize(
    "start,end", [(30.0, 10.0), (10.0, 10.0), (-1.0, 5.0), (10.0, DURATION + 1)]
)
def test_bad_spans_are_400(world, start, end) -> None:
    assert _put(world["ada"], world["song"], "x", start, end).status_code == 400


def test_bad_key_is_400(world) -> None:
    r = world["ada"].put(
        f"/api/v1/songs/{world['song']}/sections/has space",
        json={"name": "x", "start_s": 1.0, "end_s": 2.0},
    )
    assert r.status_code == 400


def test_span_bounds_skipped_without_audio(world, engine) -> None:
    with Session(engine) as db:
        song = models.Song(owner_id=world["ada_id"], title="No audio")
        db.add(song)
        db.commit()
        sid = song.id
    assert _put(world["ada"], sid, "x", 5.0, 9999.0).status_code == 200


def test_delete_full_song_is_400_but_ordinary_section_deletes(world) -> None:
    ada, song = world["ada"], world["song"]
    _full(ada, song)
    _put(ada, song, "solo", 10.0, 50.0)
    r = ada.delete(f"/api/v1/songs/{song}/sections/whole")
    assert r.status_code == 400 and "whole-song" in r.json()["error"]
    r = ada.delete(f"/api/v1/songs/{song}/sections/solo")
    assert r.status_code == 200
    assert [s["id"] for s in r.json()["sections"]] == ["whole"]


def test_delete_unknown_section_is_404(world) -> None:
    assert world["ada"].delete(f"/api/v1/songs/{world['song']}/sections/nope").status_code == 404


def test_deleting_a_section_never_touches_reps(world) -> None:
    ada, song = world["ada"], world["song"]
    _put(ada, song, "solo", 10.0, 50.0)
    with Session(world["engine"]) as db:
        db.add(models.Rep(id="r1", user_id=world["ada_id"], song_id=song, section_key="solo",
                          t="2026-01-01T00:00:00Z", speed=80.0))
        db.commit()
    assert ada.delete(f"/api/v1/songs/{song}/sections/solo").status_code == 200
    with Session(world["engine"]) as db:
        assert db.get(models.Rep, "r1") is not None


def test_stranger_gets_404_everywhere(world) -> None:
    bea, song = world["bea"], world["song"]
    assert _put(bea, song, "x", 1.0, 2.0).status_code == 404
    assert bea.delete(f"/api/v1/songs/{song}/sections/x").status_code == 404
    assert bea.get(f"/api/v1/songs/{song}/sections").status_code == 404
    assert bea.put(f"/api/v1/songs/{song}/cues", json={"cues": []}).status_code == 404
    assert bea.get(f"/api/v1/songs/{song}/cues").status_code == 404


def test_signed_out_is_401(world, make_client) -> None:
    anon = make_client()
    assert _put(anon, world["song"], "x", 1.0, 2.0).status_code == 401


def _share(world, engine) -> None:
    """Make Ada's song readable by Bea through a shared setlist."""
    with Session(engine) as db:
        sl = models.Setlist(owner_id=world["ada_id"], name="Gig")
        db.add(sl)
        db.flush()
        db.add(models.SetlistMember(setlist_id=sl.id, user_id=world["ada_id"], role="owner"))
        db.add(models.SetlistMember(setlist_id=sl.id, user_id=world["bea_id"], role="member"))
        db.add(models.SetlistEntry(setlist_id=sl.id, song_id=world["song"], position=0,
                                   added_by=world["ada_id"]))
        db.commit()


def test_user_b_sections_never_appear_in_user_a_payload(world, engine) -> None:
    _share(world, engine)
    ada, bea, song = world["ada"], world["bea"], world["song"]
    # Different keys AND the same span on both sides: spans are per user, not per song.
    assert _put(ada, song, "ada-solo", 10.0, 50.0).status_code == 200
    r = _put(bea, song, "bea-solo", 10.0, 50.0)
    assert r.status_code == 200, r.text
    assert [s["id"] for s in r.json()["sections"]] == ["bea-solo"]
    assert _put(bea, song, "bea-lick", 12.0, 14.0).status_code == 200
    a = ada.get(f"/api/v1/songs/{song}/sections").json()["sections"]
    assert [s["id"] for s in a] == ["ada-solo"]
    b = bea.get(f"/api/v1/songs/{song}/sections").json()["sections"]
    assert sorted(s["id"] for s in b) == ["bea-lick", "bea-solo"]
    # Ada's PUT response is hers alone, too.
    r = _put(ada, song, "ada-lick", 20.0, 25.0)
    assert sorted(s["id"] for s in r.json()["sections"]) == ["ada-lick", "ada-solo"]


def test_same_key_is_independent_per_user(world, engine) -> None:
    _share(world, engine)
    ada, bea, song = world["ada"], world["bea"], world["song"]
    _put(ada, song, "k", 10.0, 20.0)
    _put(bea, song, "k", 30.0, 40.0)
    assert ada.get(f"/api/v1/songs/{song}/sections").json()["sections"][0]["start_s"] == 10.0
    assert bea.get(f"/api/v1/songs/{song}/sections").json()["sections"][0]["start_s"] == 30.0


def test_ex_member_can_read_own_sections_but_not_write(world, engine) -> None:
    """Reading my own rows is allowed only while the song is readable, and writing
    needs it too (docs/09 section 3.4); once access closes both are 404 here."""
    _share(world, engine)
    bea, song = world["bea"], world["song"]
    _put(bea, song, "k", 10.0, 20.0)
    with Session(engine) as db:
        for m in db.exec(select(models.SetlistMember).where(
                models.SetlistMember.user_id == world["bea_id"])).all():
            db.delete(m)
        db.commit()
    assert _put(bea, song, "k2", 30.0, 40.0).status_code == 404


# cues -----------------------------------------------------------------------


def test_cue_list_round_trips_sorted(world) -> None:
    ada, song = world["ada"], world["song"]
    cues = [
        {"at_s": 40.0, "driver": "gx100", "payload": {"patch": "U01-1"}},
        {"at_s": 5.5, "driver": "gx100", "payload": {"patch": "U02-3"}},
    ]
    r = ada.put(f"/api/v1/songs/{song}/cues", json={"cues": cues})
    assert r.status_code == 200, r.text
    expected = sorted(cues, key=lambda c: c["at_s"])
    assert r.json()["cues"] == expected
    assert ada.get(f"/api/v1/songs/{song}/cues").json()["cues"] == expected


def test_put_cues_replaces_the_whole_list(world) -> None:
    ada, song = world["ada"], world["song"]
    ada.put(f"/api/v1/songs/{song}/cues", json={"cues": [
        {"at_s": 1.0, "driver": "gx100", "payload": {"patch": "U01-1"}}]})
    r = ada.put(f"/api/v1/songs/{song}/cues", json={"cues": [
        {"at_s": 1.0, "driver": "gx100", "payload": {"patch": "U03-2"}},
        {"at_s": 9.0, "driver": "gx100", "payload": {"patch": "U01-4"}}]})
    assert [c["payload"]["patch"] for c in r.json()["cues"]] == ["U03-2", "U01-4"]
    assert ada.put(f"/api/v1/songs/{song}/cues", json={"cues": []}).json()["cues"] == []
    assert ada.get(f"/api/v1/songs/{song}/cues").json()["cues"] == []


def test_cues_are_per_user(world, engine) -> None:
    _share(world, engine)
    ada, bea, song = world["ada"], world["bea"], world["song"]
    ada.put(f"/api/v1/songs/{song}/cues", json={"cues": [
        {"at_s": 1.0, "driver": "gx100", "payload": {"patch": "U01-1"}}]})
    assert bea.get(f"/api/v1/songs/{song}/cues").json()["cues"] == []


def test_duplicate_driver_at_is_400_and_keeps_the_old_list(world) -> None:
    ada, song = world["ada"], world["song"]
    one = {"at_s": 1.0, "driver": "gx100", "payload": {"patch": "U01-1"}}
    ada.put(f"/api/v1/songs/{song}/cues", json={"cues": [one]})
    two = {**one, "payload": {"patch": "U01-2"}}
    r = ada.put(f"/api/v1/songs/{song}/cues", json={"cues": [one, two]})
    assert r.status_code == 400
    assert ada.get(f"/api/v1/songs/{song}/cues").json()["cues"] == [one]


@pytest.mark.parametrize("cue", [
    {"at_s": -1.0, "driver": "gx100", "payload": {"patch": "U01-1"}},
    {"at_s": 1.0, "driver": "", "payload": {}},
    {"at_s": 1.0, "driver": "gx100", "payload": {"patch": "P01-1"}},  # unreachable memory
    {"at_s": 1.0, "driver": "gx100", "payload": {}},  # gx100 needs a patch
])
def test_bad_cues_are_400(world, cue) -> None:
    r = world["ada"].put(f"/api/v1/songs/{world['song']}/cues", json={"cues": [cue]})
    assert r.status_code == 400, r.text


def test_cues_feed_the_domain_adapter(world, engine) -> None:
    """The stored shape is exactly what `domain.song_from_rows` reads as patch_changes."""
    from woodshed.hosted import domain

    ada, song = world["ada"], world["song"]
    ada.put(f"/api/v1/songs/{song}/cues", json={"cues": [
        {"at_s": 3.0, "driver": "gx100", "payload": {"patch": "U01-1"}}]})
    with Session(engine) as db:
        rows = db.exec(select(models.Cue).where(models.Cue.song_id == song)).all()
        s = domain.song_from_rows(db.get(models.Song, song), cues=rows)
    assert [(c.at_s, c.patch) for c in s.patch_changes] == [(3.0, "U01-1")]
