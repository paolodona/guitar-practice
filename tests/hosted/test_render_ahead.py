"""The 202 body is `{rendering: true, key, ahead}`: `ahead` is how many *queued* jobs will run
before this one (a running job is not counted; a promoted job keeps its place). No polling:
the worker is held on an Event."""

from __future__ import annotations

import threading

import pytest
from test_renders_api import FAKE_AUDIO, add_song, url

from woodshed.hosted.jobs import BACKFILL, WAITING, WARM, JobQueue
from woodshed.hosted.routers import renders


def _blocked_queue(**kw) -> tuple[JobQueue, threading.Event]:
    q = JobQueue(**kw)
    started, release = threading.Event(), threading.Event()
    q.submit("gate", lambda: (started.set(), release.wait(10)))
    assert started.wait(10)
    return q, release


def test_ahead_of_counts_only_queued_jobs_that_run_first() -> None:
    q, release = _blocked_queue()
    noop = lambda: None  # noqa: E731
    q.submit("a", noop)
    q.submit("b", noop)
    q.submit("c", noop, priority=BACKFILL)
    q.submit("d", noop, priority=WARM)
    assert [q.ahead_of(k) for k in "abdc"] == [0, 1, 2, 3]  # priority, then FIFO
    assert q.ahead_of("gate") == 0  # running
    assert q.ahead_of("unknown") == 0
    release.set()
    assert q.wait_idle(10)


def test_a_promoted_job_moves_up() -> None:
    q, release = _blocked_queue()
    noop = lambda: None  # noqa: E731
    q.submit("a", noop, priority=WARM)
    q.submit("b", noop, priority=WARM)
    assert q.ahead_of("b") == 1
    q.submit("b", noop, priority=WAITING)  # someone now waits on it
    assert q.ahead_of("b") == 0 and q.ahead_of("a") == 1
    release.set()
    assert q.wait_idle(10)


@pytest.fixture
def world(client, engine, login, tmp_path, monkeypatch):
    def fake(spec, source, dest):
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(FAKE_AUDIO)
        return dest

    monkeypatch.setattr(renders, "render_job", fake)
    monkeypatch.setattr(renders, "rubberband_version", lambda: "rb-test")

    class W:
        pass

    w = W()
    w.client, w.engine, w.data = client, engine, tmp_path
    w.ada, _ = login(client, "ada@example.com")
    return w


def test_the_202_body_reports_how_many_renders_are_ahead(world) -> None:
    q, release = _blocked_queue(name="render")
    world.client.app.state.render_runner = q
    sid = add_song(world, world.ada)
    bodies = []
    for speed in (50, 52.5, 55):
        res = world.client.get(url(sid), params={"speed": speed})
        assert res.status_code == 202
        bodies.append(res.json())
    assert [b["ahead"] for b in bodies] == [0, 1, 2]
    assert all(b["rendering"] is True and b["key"] for b in bodies)
    again = world.client.get(url(sid), params={"speed": 55}).json()  # a re-poll: same place
    assert again["ahead"] == 2 and again["key"] == bodies[2]["key"]
    release.set()
    assert q.wait_idle(10)
