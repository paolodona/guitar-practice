"""`GET /api/v1/setlists/{id}/dashboard`: the payload the browser used to compose from
2N+2 requests, built server-side from my sections and my reps (ported from the old
`server.py::_setlist` and `practice.next_up_from`)."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import pytest
from sqlmodel import Session, select
from test_songs_api import add_rep, add_section, add_setlist, add_song

from woodshed.hosted.db.models import Section, Setlist

SHA2 = "cd" * 32


def _url(sid: str) -> str:
    return f"/api/v1/setlists/{sid}/dashboard"


def _days_ago(n: float) -> str:
    return (datetime.now(UTC) - timedelta(days=n)).strftime("%Y-%m-%dT%H:%M:%SZ")


@pytest.fixture
def world(client, engine, login):
    class W:
        pass

    w = W()
    w.client, w.engine = client, engine
    w.ada, _ = login(client, "ada@example.com")
    w.bo, _ = login(client, "bo@example.com")
    w.cy, _ = login(client, "cy@example.com")
    w.as_ = lambda email: login(client, email)
    w.as_("ada@example.com")
    return w


def _two_song_setlist(w, **kw):
    s1 = add_song(w.engine, w.ada, title="One", duration=200.0)
    s2 = add_song(w.engine, w.ada, title="Two", sha=SHA2, duration=100.0)
    sid, _ = add_setlist(w.engine, w.ada, s1, members=[w.bo], **kw)
    with Session(w.engine) as db:
        from woodshed.hosted.db.models import SetlistEntry

        db.add(SetlistEntry(setlist_id=sid, song_id=s2, position=1, added_by=w.ada))
        db.commit()
    return sid, s1, s2


def test_signed_out_and_strangers(world) -> None:
    sid, *_ = _two_song_setlist(world)
    world.client.cookies.clear()
    assert world.client.get(_url(sid)).status_code == 401
    world.as_("cy@example.com")
    assert world.client.get(_url(sid)).status_code == 404
    world.as_("ada@example.com")
    assert world.client.get(_url("nope")).status_code == 404


def test_shape_and_order(world) -> None:
    sid, s1, s2 = _two_song_setlist(world, tuning="E standard")
    body = world.client.get(_url(sid)).json()
    assert {"id", "slug", "name", "tuning", "date", "venue", "version", "role", "weeks_to_gig",
            "song_count", "songs_at_target", "needs_audio_count", "total_duration_s",
            "next_up", "rows"} <= set(body)
    assert body["slug"] == body["id"] == sid and body["role"] == "owner"
    assert [r["slug"] for r in body["rows"]] == [s1, s2]
    row = body["rows"][0]
    assert {"slug", "entry_id", "title", "artist", "shift", "needs_audio", "readiness",
            "section_count", "sections_under_target", "last_practised", "progress", "runs",
            "last_run", "freshness"} <= set(row)
    assert row["title"] == "One" and isinstance(row["shift"], int)
    assert body["song_count"] == 2 and body["total_duration_s"] == 300.0
    assert world.client.get(_url(sid)).headers["cache-control"] == "no-store"


def test_a_song_without_audio_is_a_needs_audio_row(world) -> None:
    s1 = add_song(world.engine, world.ada, title="One")
    s2 = add_song(world.engine, world.ada, title="Bare", sha=None)
    sid, _ = add_setlist(world.engine, world.ada, s1)
    with Session(world.engine) as db:
        from woodshed.hosted.db.models import SetlistEntry

        db.add(SetlistEntry(setlist_id=sid, song_id=s2, position=1, added_by=world.ada))
        db.commit()
    body = world.client.get(_url(sid)).json()
    bare = body["rows"][1]
    assert bare["needs_audio"] is True and bare["readiness"] is None
    assert bare["section_count"] == 0 and bare["last_practised"] is None
    assert body["needs_audio_count"] == 1 and body["total_duration_s"] == 200.0


def test_it_is_a_pure_read(world) -> None:
    sid, s1, _ = _two_song_setlist(world)
    world.client.get(_url(sid))
    with Session(world.engine) as db:
        assert db.exec(select(Section)).all() == []


def test_readiness_and_counts_are_mine_not_the_owners(world) -> None:
    sid, s1, s2 = _two_song_setlist(world)
    add_section(world.engine, world.ada, s1, "solo", 10, 30)
    add_section(world.engine, world.bo, s1, "solo", 10, 30)
    for _ in range(3):
        add_rep(world.engine, world.ada, s1, "solo", 100)
    ada = world.client.get(_url(sid)).json()["rows"][0]
    assert ada["readiness"] > 0 and ada["sections_under_target"] == 0
    assert ada["section_count"] == 1 and ada["last_practised"]
    world.as_("bo@example.com")
    bo = world.client.get(_url(sid)).json()
    assert bo["role"] == "member"
    assert bo["rows"][0]["readiness"] == 0.0 and bo["rows"][0]["sections_under_target"] == 1
    assert bo["rows"][0]["last_practised"] is None
    assert bo["songs_at_target"] == 0


def test_readiness_matches_the_song_payload_for_this_setlist(world) -> None:
    sid, s1, _ = _two_song_setlist(world)
    add_section(world.engine, world.ada, s1, "solo", 10, 30)
    add_rep(world.engine, world.ada, s1, "solo", 100)
    add_rep(world.engine, world.ada, s1, "solo", 100)
    row = world.client.get(_url(sid)).json()["rows"][0]
    song = world.client.get(f"/api/v1/songs/{s1}?setlist={sid}").json()
    assert row["readiness"] == song["readiness"]["ratio"]
    assert row["shift"] == song["shift"]["value"]


def test_shift_follows_override_entry_derived(world) -> None:
    s1 = add_song(world.engine, world.ada, recording_tuning="E standard")
    sid, _ = add_setlist(world.engine, world.ada, s1, tuning="Eb standard")
    assert world.client.get(_url(sid)).json()["rows"][0]["shift"] == -1
    with Session(world.engine) as db:
        from woodshed.hosted.db.models import SetlistEntry

        e = db.exec(select(SetlistEntry)).one()
        e.default_shift = 2
        db.add(e)
        db.commit()
    assert world.client.get(_url(sid)).json()["rows"][0]["shift"] == 2


def test_songs_at_target_needs_counting_sections_all_reached(world) -> None:
    sid, s1, s2 = _two_song_setlist(world)
    add_section(world.engine, world.ada, s1, "solo", 10, 30)
    add_section(world.engine, world.ada, s2, "riff", 10, 30)
    for _ in range(3):
        add_rep(world.engine, world.ada, s1, "solo", 100)
    body = world.client.get(_url(sid)).json()
    assert body["songs_at_target"] == 1
    assert [r["sections_under_target"] for r in body["rows"]] == [0, 1]


def test_runs_and_section_count_exclude_it(world) -> None:
    sid, s1, _ = _two_song_setlist(world)
    add_section(world.engine, world.ada, s1, "whole-song", 0, 200, full_song=1)
    add_section(world.engine, world.ada, s1, "solo", 10, 30)
    add_rep(world.engine, world.ada, s1, "whole-song", 100)
    add_rep(world.engine, world.ada, s1, "whole-song", 100)
    row = world.client.get(_url(sid)).json()["rows"][0]
    assert row["runs"] == 2 and row["section_count"] == 1


def test_weeks_to_gig(world) -> None:
    sid, *_ = _two_song_setlist(world)

    def set_date(d: str | None) -> None:
        with Session(world.engine) as db:
            sl = db.get(Setlist, sid)
            sl.date = d
            db.add(sl)
            db.commit()

    assert world.client.get(_url(sid)).json()["weeks_to_gig"] is None
    set_date((date.today() + timedelta(days=15)).isoformat())
    body = world.client.get(_url(sid)).json()
    assert body["weeks_to_gig"] == 2 and body["date"]
    set_date((date.today() - timedelta(days=9)).isoformat())
    assert world.client.get(_url(sid)).json()["weeks_to_gig"] == 0


# gig readiness (2026-12-23) -------------------------------------------------------------


def _set(w, sid: str, **fields) -> None:
    with Session(w.engine) as db:
        sl = db.get(Setlist, sid)
        for k, v in fields.items():
            setattr(sl, k, v)
        db.add(sl)
        db.commit()


def test_progress_is_parts_and_runs_averaged_over_the_songs(world) -> None:
    sid, s1, s2 = _two_song_setlist(world)
    add_section(world.engine, world.ada, s1, "solo", 10, 30)
    for _ in range(3):
        add_rep(world.engine, world.ada, s1, "solo", 100, t=_days_ago(1))
    for _ in range(10):
        add_rep(world.engine, world.ada, s2, "whole-song", 100, t=_days_ago(1))
    body = world.client.get(_url(sid)).json()
    one, two = body["rows"]
    assert (one["progress"], one["runs"], one["freshness"]) == (0.5, 0, "never_run")
    assert (two["progress"], two["runs"], two["freshness"]) == (0.5, 10, "fresh")
    assert two["last_run"]
    assert body["progress"] == 0.5 and body["parts"] == 1.0
    assert (body["runs_done"], body["runs_total"], body["runs_target"]) == (10, 40, 20)
    assert body["freshness"] == {"never_played": 0, "never_run": 1, "quiet": 0}


def test_the_setlist_sets_the_run_target(world) -> None:
    sid, s1, _ = _two_song_setlist(world)
    _set(world, sid, runs_target=5)
    for _ in range(5):
        add_rep(world.engine, world.ada, s1, "whole-song", 100, t=_days_ago(1))
    body = world.client.get(_url(sid)).json()
    assert body["rows"][0]["progress"] == 1.0 and body["runs_total"] == 10


def test_progress_is_per_user(world) -> None:
    sid, s1, _ = _two_song_setlist(world)
    for _ in range(4):
        add_rep(world.engine, world.ada, s1, "whole-song", 100, t=_days_ago(1))
    assert world.client.get(_url(sid)).json()["runs_done"] == 4
    world.as_("bo@example.com")
    bo = world.client.get(_url(sid)).json()
    assert bo["runs_done"] == 0 and bo["progress"] == 0.0
    assert bo["freshness"]["never_played"] == 2


def test_the_forecast(world) -> None:
    sid, s1, _ = _two_song_setlist(world)
    body = world.client.get(_url(sid)).json()["forecast"]
    assert body["verdict"] == "no_pace" and body["needed_minutes_per_week"] is None
    # 20 runs each of a 200 s and a 100 s song
    assert body["remaining_minutes"] == pytest.approx(20 * 300 / 60)
    _set(world, sid, date=(date.today() + timedelta(days=70)).isoformat())
    for _ in range(60):  # five minutes of drilling, three weeks ago
        add_rep(world.engine, world.ada, s1, "drill", 100, t=_days_ago(20))
    body = world.client.get(_url(sid)).json()["forecast"]
    assert body["verdict"] == "behind" and body["ready_on"]
    assert body["pace_minutes_per_week"] > 0 and body["needed_minutes_per_week"] > 9


def test_next_up(world) -> None:
    sid, s1, s2 = _two_song_setlist(world)
    add_rep(world.engine, world.ada, s1, "whole-song", 100, t=_days_ago(1))
    nu = world.client.get(_url(sid)).json()["next_up"]
    assert (nu["song_slug"], nu["kind"], nu["section_id"]) == (s2, "run", "whole-song")
    assert nu["song_title"] == "Two" and nu["freshness"] == "never_played"
    add_section(world.engine, world.ada, s2, "riff", 10, 30)
    nu = world.client.get(_url(sid)).json()["next_up"]
    assert (nu["song_slug"], nu["kind"], nu["section_id"]) == (s2, "learn", "riff")
    assert nu["target_speed"] == 100.0 and nu["reached"] == 0.0


def test_next_up_is_null_when_there_is_nothing_with_audio(world) -> None:
    s1 = add_song(world.engine, world.ada, title="Bare", sha=None)
    sid, _ = add_setlist(world.engine, world.ada, s1)
    body = world.client.get(_url(sid)).json()
    assert body["next_up"] is None and body["progress"] == 0.0


def test_my_settings_weights_drive_the_ranking(world) -> None:
    sid, s1, s2 = _two_song_setlist(world)
    for _ in range(19):
        add_rep(world.engine, world.ada, s1, "whole-song", 100, t=_days_ago(40))
    add_rep(world.engine, world.ada, s2, "whole-song", 100, t=_days_ago(1))
    assert world.client.get(_url(sid)).json()["next_up"]["song_slug"] == s1  # quiet longest
    world.client.put("/api/v1/me/settings", json={"defaults": {"weight_gap": 5.0}})
    assert world.client.get(_url(sid)).json()["next_up"]["song_slug"] == s2  # furthest behind


def test_the_owner_sets_the_gig_date_and_run_target(world) -> None:
    sid, *_ = _two_song_setlist(world)
    url = f"/api/v1/setlists/{sid}"
    got = world.client.patch(url, json={"date": "2027-02-17", "runs_target": 30})
    assert got.status_code == 200, got.text
    assert got.json()["runs_target"] == 30 and got.json()["date"] == "2027-02-17"
    assert world.client.get(_url(sid)).json()["runs_target"] == 30
    for bad in ({"runs_target": 0}, {"runs_target": 1000}, {"date": "next spring"}):
        assert world.client.patch(url, json=bad).status_code == 422, bad
    got = world.client.patch(url, json={"date": None, "runs_target": None})
    assert got.json()["date"] is None and got.json()["runs_target"] is None
    assert world.client.get(_url(sid)).json()["runs_target"] == 20
    world.as_("bo@example.com")
    assert world.client.patch(url, json={"runs_target": 1}).status_code == 404
