"""docs/09 task 2.8: the interim render endpoint. A fake render function stands in for
Rubber Band (never a real subprocess in this suite); the queue is the real `RenderRunner`."""

from __future__ import annotations

import time

import pytest
from sqlmodel import Session, select

from woodshed.hosted.db.models import (
    AudioBlob,
    CacheEntry,
    Section,
    Setlist,
    SetlistEntry,
    SetlistMember,
    Song,
)
from woodshed.hosted.routers import renders
from woodshed.hosted.storage.blobs import blob_path

SHA = "cd" * 32
IMMUTABLE = "private, max-age=31536000, immutable"
FAKE_AUDIO = b"fLaC-fake-render"


@pytest.fixture
def calls(monkeypatch) -> list:
    made: list = []

    def fake(spec, source, dest):
        made.append(spec)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(FAKE_AUDIO)
        return dest

    monkeypatch.setattr(renders, "render_job", fake)
    monkeypatch.setattr(renders, "rubberband_version", lambda: "rb-test")
    return made


@pytest.fixture
def world(client, engine, login, tmp_path, calls):
    class World:
        pass

    w = World()
    w.client, w.engine, w.data = client, engine, tmp_path
    w.ada, _ = login(client, "ada@example.com")
    w.bo, _ = login(client, "bo@example.com")
    w.cy, _ = login(client, "cy@example.com")
    w.as_ = lambda email: login(client, email)
    w.as_("ada@example.com")
    return w


def add_song(w, owner: str, *, start_s=10.0, end_s=20.0) -> str:
    """A song whose blob is SHA, with `owner`'s own section `solo` over [start_s, end_s]."""
    with Session(w.engine) as db:
        if db.get(AudioBlob, SHA) is None:
            db.add(AudioBlob(sha256=SHA, bytes=4, ext="wav", duration_s=100.0,
                             analysis_state="done"))
            path = blob_path(w.data, SHA)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"RIFF")
            db.flush()
        song = Song(owner_id=owner, title="S", blob_sha256=SHA, tempo_bpm=120.0)
        db.add(song)
        db.flush()
        db.add(Section(user_id=owner, song_id=song.id, key="solo", name="Solo",
                       start_s=start_s, end_s=end_s))
        db.commit()
        return song.id


def share(w, owner: str, song_id: str, member: str, *, start_s=10.0, end_s=20.0) -> None:
    with Session(w.engine) as db:
        sl = Setlist(owner_id=owner, name="Gig")
        db.add(sl)
        db.flush()
        db.add(SetlistMember(setlist_id=sl.id, user_id=owner, role="owner"))
        db.add(SetlistMember(setlist_id=sl.id, user_id=member, role="member"))
        db.add(SetlistEntry(setlist_id=sl.id, song_id=song_id, position=0, added_by=owner))
        db.add(Section(user_id=member, song_id=song_id, key="solo", name="Solo",
                       start_s=start_s, end_s=end_s))
        db.commit()


def url(sid: str, key: str = "solo") -> str:
    return f"/api/v1/songs/{sid}/sections/{key}/render"


def fetch(w, sid: str, *, wait: bool = True, **params):
    """GET until the 202 turns into something else (the worker is a real thread)."""
    res = w.client.get(url(sid), params=params)
    deadline = time.time() + 5
    while wait and res.status_code == 202 and time.time() < deadline:
        time.sleep(0.01)
        res = w.client.get(url(sid), params=params)
    return res


# the 202 -> 200 dance ----------------------------------------------------------------------


def test_a_miss_is_202_then_200_with_the_same_key(world, calls) -> None:
    sid = add_song(world, world.ada)
    first = fetch(world, sid, wait=False, speed=60, shift=-1)
    assert first.status_code == 202
    assert first.json()["rendering"] is True
    key = first.json()["key"]
    assert first.headers["cache-control"] == "no-store"

    done = fetch(world, sid, speed=60, shift=-1)
    assert done.status_code == 200
    assert done.json() == {"key": key, "url": f"/api/v1/renders/{key}"}
    # the hit queued the next rung behind it, so the requested render is the first call
    assert (calls[0].speed_pct, calls[0].shift, calls[0].codec) == (60.0, -1, "flac")
    assert calls[0].rubberband_version == "rb-test"

    with Session(world.engine) as db:
        row = db.get(CacheEntry, key)
        assert row is not None and row.kind == "render" and row.blob_sha256 == SHA
        assert row.rel_path == f"cache/renders/{key}.flac" and row.bytes == len(FAKE_AUDIO)
    assert (world.data / "cache" / "renders" / f"{key}.flac").is_file()


def test_the_rendered_file_is_immutable_and_range_served(world) -> None:
    sid = add_song(world, world.ada)
    done = fetch(world, sid, speed=60, shift=0)
    res = world.client.get(done.json()["url"])
    assert res.status_code == 200 and res.content == FAKE_AUDIO
    assert res.headers["cache-control"] == IMMUTABLE
    assert res.headers["accept-ranges"] == "bytes"
    part = world.client.get(done.json()["url"], headers={"Range": "bytes=0-3"})
    assert part.status_code == 206 and part.content == FAKE_AUDIO[:4]
    assert part.headers["cache-control"] == IMMUTABLE


def test_warm_builds_on_a_miss_and_sends_no_audio_on_a_hit(world, calls) -> None:
    sid = add_song(world, world.ada)
    assert fetch(world, sid, wait=False, speed=60, shift=0, warm=1).status_code == 202
    hit = fetch(world, sid, speed=60, shift=0, warm=1)
    assert hit.status_code == 204 and hit.content == b""
    assert hit.headers["cache-control"] == "no-store"
    assert [c.speed_pct for c in calls[:1]] == [60.0]


def test_a_cache_hit_plans_ahead_the_next_rung_only_when_it_is_on_the_grid(world, calls) -> None:
    sid = add_song(world, world.ada)
    fetch(world, sid, speed=60, shift=0)
    deadline = time.time() + 5
    while len(calls) < 2 and time.time() < deadline:
        fetch(world, sid, speed=60, shift=0)
        time.sleep(0.01)
    assert sorted({c.speed_pct for c in calls}) == [60.0, 65.0]  # default ladder_step is 5


def test_a_failing_render_surfaces_as_500(world, monkeypatch) -> None:
    def boom(spec, source, dest):
        raise RuntimeError("rubberband exploded")

    monkeypatch.setattr(renders, "render_job", boom)
    sid = add_song(world, world.ada)
    res = fetch(world, sid, wait=False, speed=60, shift=0)
    deadline = time.time() + 5
    while res.status_code == 202 and time.time() < deadline:
        time.sleep(0.01)
        res = fetch(world, sid, wait=False, speed=60, shift=0)
    assert res.status_code == 500 and res.json()["error"] == "render_failed"


# content addressing ------------------------------------------------------------------------


def test_two_users_with_identical_spans_share_one_key_and_one_file(world, calls) -> None:
    sid = add_song(world, world.ada)
    share(world, world.ada, sid, world.bo)
    world.as_("ada@example.com")
    ada = fetch(world, sid, speed=60, shift=0)
    world.as_("bo@example.com")
    bo = fetch(world, sid, speed=60, shift=0)
    assert ada.status_code == bo.status_code == 200
    assert ada.json()["key"] == bo.json()["key"]
    assert [c.speed_pct for c in calls].count(60.0) == 1  # rendered once for both members
    assert (world.data / "cache" / "renders" / f"{ada.json()['key']}.flac").is_file()
    assert world.client.get(bo.json()["url"]).content == FAKE_AUDIO


def test_a_different_span_speed_or_shift_is_a_different_key(world) -> None:
    sid = add_song(world, world.ada)
    other = add_song(world, world.ada, start_s=10.5, end_s=20.0)
    keys = {
        fetch(world, sid, speed=60, shift=0).json()["key"],
        fetch(world, sid, speed=62.5, shift=0).json()["key"],
        fetch(world, sid, speed=60, shift=2).json()["key"],
        fetch(world, other, speed=60, shift=0).json()["key"],
    }
    assert len(keys) == 4


# validation --------------------------------------------------------------------------------


@pytest.mark.parametrize("speed", ["31", "24", "151", "62.4", "0", "-60", "abc", "nan"])
def test_off_grid_speed_is_422(world, speed) -> None:
    sid = add_song(world, world.ada)
    res = world.client.get(url(sid), params={"speed": speed, "shift": 0})
    assert res.status_code == 422 and res.json()["error"] == "invalid"


@pytest.mark.parametrize("speed", ["25", "62.5", "100", "150"])
def test_grid_speeds_are_accepted(world, speed) -> None:
    sid = add_song(world, world.ada)
    assert world.client.get(url(sid), params={"speed": speed, "shift": 0}).status_code in (200, 202)


@pytest.mark.parametrize("shift", ["7", "-7", "1.5", "x"])
def test_shift_outside_plus_minus_six_or_not_an_integer_is_422(world, shift) -> None:
    sid = add_song(world, world.ada)
    res = world.client.get(url(sid), params={"speed": 60, "shift": shift})
    assert res.status_code == 422


def test_only_flac_for_now(world) -> None:
    sid = add_song(world, world.ada)
    assert world.client.get(url(sid), params={"speed": 60, "shift": 0, "codec": "opus"}
                            ).status_code == 422


# authorization -----------------------------------------------------------------------------


def test_a_stranger_gets_404_on_the_render_and_on_the_file(world) -> None:
    sid = add_song(world, world.ada)
    done = fetch(world, sid, speed=60, shift=0)
    world.as_("cy@example.com")
    assert world.client.get(url(sid), params={"speed": 60, "shift": 0}).status_code == 404
    assert world.client.get(done.json()["url"]).status_code == 404  # key alone is not a grant


def test_an_unknown_section_or_key_is_404(world) -> None:
    sid = add_song(world, world.ada)
    assert world.client.get(url(sid, "nope"), params={"speed": 60, "shift": 0}).status_code == 404
    assert world.client.get("/api/v1/renders/" + "0" * 32).status_code == 404
    assert world.client.get("/api/v1/renders/..%2f..%2fetc").status_code == 404


def test_leaving_the_setlist_closes_the_file(world) -> None:
    sid = add_song(world, world.ada)
    share(world, world.ada, sid, world.bo)
    world.as_("bo@example.com")
    done = fetch(world, sid, speed=60, shift=0)
    assert world.client.get(done.json()["url"]).status_code == 200
    with Session(world.engine) as db:
        for m in db.exec(select(SetlistMember).where(SetlistMember.user_id == world.bo)):
            db.delete(m)
        db.commit()
    assert world.client.get(done.json()["url"]).status_code == 404


def test_needs_audio_song_is_404(world) -> None:
    with Session(world.engine) as db:
        song = Song(owner_id=world.ada, title="No audio")
        db.add(song)
        db.commit()
        sid = song.id
    assert world.client.get(url(sid), params={"speed": 60, "shift": 0}).status_code == 404
