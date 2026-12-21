"""Task 4.2/4.3 wiring in `routers/renders.py`: the per-user 429, eviction after a render, and
the access bump on serving. Waits on the queue's own `wait_idle`, never a polling loop."""

from __future__ import annotations

import threading

import pytest
from sqlmodel import Session
from test_renders_api import FAKE_AUDIO, add_song, url

from woodshed.hosted.db.models import CacheEntry
from woodshed.hosted.jobs import JobQueue
from woodshed.hosted.routers import renders
from woodshed.hosted.storage import cache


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
    return w


def seed_queue(w, **kwargs) -> JobQueue:
    q = JobQueue(name="render", **kwargs)
    w.client.app.state.render_runner = q
    return q


def test_the_fifth_queued_render_for_one_user_is_a_429_with_retry_after(world) -> None:
    q = seed_queue(world)
    started, release = threading.Event(), threading.Event()
    q.submit("gate", lambda: (started.set(), release.wait(10)), user_id="someone-else")
    assert started.wait(10)
    sid = add_song(world, world.ada)
    for speed in (50, 52.5, 55, 57.5):
        assert world.client.get(url(sid), params={"speed": speed}).status_code == 202
    fifth = world.client.get(url(sid), params={"speed": 60})
    assert fifth.status_code == 429
    assert fifth.headers["retry-after"] == "5"
    assert fifth.headers["cache-control"] == "no-store"
    release.set()
    assert q.wait_idle(10)


def test_a_render_evicts_older_entries_past_the_cap_but_never_itself(make_client, engine, login,
                                                                    tmp_path, calls) -> None:
    client = make_client(render_cache_gb=len(FAKE_AUDIO) * 1.5 / 1024**3)  # room for 1.5 files
    ada, _ = login(client, "ada@example.com")

    class W:
        pass

    w = W()
    w.client, w.engine, w.data = client, engine, tmp_path
    sid = add_song(w, ada)
    q = seed_queue(w)

    assert client.get(url(sid), params={"speed": 50}).status_code == 202
    assert q.wait_idle(10)
    [first] = _keys(engine)
    with Session(engine) as db:  # make it old enough to be fair game
        row = db.get(CacheEntry, first)
        row.last_access_at = "2000-01-01T00:00:00Z"
        db.add(row)
        db.commit()

    assert client.get(url(sid), params={"speed": 55}).status_code == 202
    assert q.wait_idle(10)
    [second] = _keys(engine)
    assert second != first
    assert not (tmp_path / "cache" / "renders" / f"{first}.flac").exists()
    assert (tmp_path / "cache" / "renders" / f"{second}.flac").is_file()


def test_serving_a_render_bumps_last_access_once_not_every_time(world, engine) -> None:
    sid = add_song(world, world.ada)
    q = seed_queue(world)
    world.client.get(url(sid), params={"speed": 50})
    assert q.wait_idle(10)
    [key] = _keys(engine)
    with Session(engine) as db:
        row = db.get(CacheEntry, key)
        row.last_access_at = "2000-01-01T00:00:00Z"
        db.add(row)
        db.commit()
    assert world.client.get(f"/api/v1/renders/{key}").content == FAKE_AUDIO
    with Session(engine) as db:
        bumped = db.get(CacheEntry, key).last_access_at
    assert bumped > "2020"
    world.client.get(f"/api/v1/renders/{key}")
    with Session(engine) as db:
        assert db.get(CacheEntry, key).last_access_at == bumped
    assert cache.touch  # the same throttle the unit tests pin


def _keys(engine) -> list[str]:
    from sqlmodel import select

    with Session(engine) as db:
        return [row.key for row in db.exec(select(CacheEntry))]
