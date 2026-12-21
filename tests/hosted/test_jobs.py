"""docs/09 task 4.2: the job queue. Fake jobs only (never a real rubberband or subprocess).
Ordering is made deterministic with a blocker job that is *known to be running* (an Event it
sets) before anything else is queued, so no test polls."""

from __future__ import annotations

import threading

import pytest
from sqlmodel import Session

from woodshed.hosted import jobs
from woodshed.hosted.db.models import AudioBlob, User

WAIT = 10


class Gate:
    """A job that parks the single worker until released."""

    def __init__(self) -> None:
        self.started = threading.Event()
        self.release = threading.Event()

    def __call__(self) -> None:
        self.started.set()
        assert self.release.wait(WAIT)


def parked(q: jobs.JobQueue) -> Gate:
    gate = Gate()
    q.submit("gate", gate, priority=0, user_id="other")
    assert gate.started.wait(WAIT)
    return gate


def test_priority_order_then_fifo_within_a_tier():
    q = jobs.JobQueue(per_user_cap=99)
    order: list[str] = []
    gate = parked(q)
    for name, prio in [("backfill", 3), ("ahead1", 2), ("warm", 1), ("ahead2", 2), ("wait", 0)]:
        q.submit(name, lambda n=name: order.append(n), priority=prio, user_id="u")
    gate.release.set()
    assert q.wait_idle(WAIT)
    assert order == ["wait", "warm", "ahead1", "ahead2", "backfill"]


def test_fifth_queued_job_for_one_user_is_refused_with_retry_after():
    q = jobs.JobQueue()
    gate = parked(q)
    for i in range(4):
        assert q.submit(f"k{i}", lambda: None, user_id="ada") is True
    with pytest.raises(jobs.QueueFull) as full:
        q.submit("k4", lambda: None, user_id="ada")
    assert full.value.retry_after == 5
    # another user is unaffected, and the refused key was not queued
    assert q.submit("other-job", lambda: None, user_id="bo") is True
    assert not q.in_progress("k4")
    gate.release.set()
    assert q.wait_idle(WAIT)


def test_a_render_someone_waits_on_is_never_refused_because_of_guesses():
    # FOUND LIVE 2026-12-21: opening the practice screen queued four warm/plan-ahead renders,
    # so the render the user then actually asked for answered 429 and playback stayed on the
    # live stretcher. The cap is per CLASS: guesses fill their own, never the waiting one.
    q = jobs.JobQueue()
    gate = parked(q)
    for i in range(4):
        assert q.submit(f"guess{i}", lambda: None, priority=jobs.WARM, user_id="ada") is True
    with pytest.raises(jobs.QueueFull):  # a fifth GUESS is still refused
        q.submit("guess4", lambda: None, priority=jobs.AHEAD, user_id="ada")
    assert q.submit("wanted", lambda: None, priority=jobs.WAITING, user_id="ada") is True
    gate.release.set()
    assert q.wait_idle(WAIT)


def test_waiting_renders_have_their_own_cap():
    q = jobs.JobQueue()
    gate = parked(q)
    for i in range(4):
        assert q.submit(f"w{i}", lambda: None, priority=jobs.WAITING, user_id="ada") is True
    with pytest.raises(jobs.QueueFull):
        q.submit("w4", lambda: None, priority=jobs.WAITING, user_id="ada")
    gate.release.set()
    assert q.wait_idle(WAIT)


def test_the_cap_frees_as_jobs_start():
    q = jobs.JobQueue(per_user_cap=1)
    gate = parked(q)
    q.submit("a", lambda: None, user_id="ada")
    with pytest.raises(jobs.QueueFull):
        q.submit("b", lambda: None, user_id="ada")
    gate.release.set()
    assert q.wait_idle(WAIT)
    assert q.submit("b", lambda: None, user_id="ada") is True
    assert q.wait_idle(WAIT)


def test_identical_keys_run_once_even_across_users():
    q = jobs.JobQueue()
    ran: list[str] = []
    gate = parked(q)
    assert q.submit("same", lambda: ran.append("a"), user_id="ada") is True
    assert q.submit("same", lambda: ran.append("b"), user_id="bo") is False
    assert q.queued_for("bo") == 0  # a deduped submit costs its user nothing
    gate.release.set()
    assert q.wait_idle(WAIT)
    assert ran == ["a"]


def test_a_waiting_request_promotes_a_queued_guess():
    q = jobs.JobQueue()
    order: list[str] = []
    gate = parked(q)
    q.submit("x", lambda: order.append("x"), priority=2, user_id="u")
    q.submit("y", lambda: order.append("y"), priority=1, user_id="u")
    assert q.submit("x", lambda: order.append("x2"), priority=0, user_id="u") is False
    gate.release.set()
    assert q.wait_idle(WAIT)
    assert order == ["x", "y"]  # promoted past y, and still run exactly once


def test_error_is_kept_until_the_key_is_tried_again():
    q = jobs.JobQueue()

    def boom() -> None:
        raise RuntimeError("no rubberband")

    q.submit("k", boom)
    assert q.wait_idle(WAIT)
    assert q.error("k") == "no rubberband"
    q.submit("k", lambda: None)
    assert q.wait_idle(WAIT)
    assert q.error("k") is None


def test_after_job_runs_after_every_job_even_a_failed_one():
    seen: list[tuple[str, bool]] = []
    q = jobs.JobQueue(after_job=lambda key, ok: seen.append((key, ok)))
    q.submit("good", lambda: None)
    q.submit("bad", lambda: 1 / 0)
    assert q.wait_idle(WAIT)
    assert seen == [("good", True), ("bad", False)]


def test_one_worker_never_overlaps_jobs():
    q = jobs.JobQueue()
    live, peak = [0], [0]
    lock = threading.Lock()

    def work() -> None:
        with lock:
            live[0] += 1
            peak[0] = max(peak[0], live[0])
        with lock:
            live[0] -= 1

    for i in range(8):
        q.submit(f"k{i}", work, user_id=f"u{i}")
    assert q.wait_idle(WAIT)
    assert peak[0] == 1


# analysis -----------------------------------------------------------------------------------


def test_nice_prefix_is_ten_where_nice_exists_and_empty_where_it_does_not():
    assert jobs.nice_prefix("linux", which=lambda _n: "/usr/bin/nice") == ["nice", "-n", "10"]
    assert jobs.nice_prefix("win32", which=lambda _n: "C:/nice.exe") == []
    assert jobs.nice_prefix("linux", which=lambda _n: None) == []


def test_analysis_runs_as_a_nice_subprocess_of_this_module(tmp_path):
    calls: list[list[str]] = []

    class Done:
        returncode = 0
        stderr = b""

    job = jobs.analysis_job("ab" * 32, tmp_path, run=lambda argv, **_: calls.append(argv) or Done(),
                            nice=["nice", "-n", "10"])
    job()
    [argv] = calls
    assert argv[:3] == ["nice", "-n", "10"]
    assert argv[-4:] == ["-m", "woodshed.hosted.jobs", "analyze", "ab" * 32]
    assert argv[3] == jobs.sys.executable


def test_a_failing_analysis_subprocess_raises_with_its_stderr(tmp_path):
    class Died:
        returncode = 3
        stderr = b"line1\nlibrosa exploded"

    job = jobs.analysis_job("ab" * 32, tmp_path, run=lambda *_a, **_k: Died(), nice=[])
    with pytest.raises(RuntimeError, match="librosa exploded"):
        job()


def test_pending_analyses_are_reenqueued_on_startup_at_backfill_priority(engine, tmp_path):
    with Session(engine) as db:
        db.add(User(id="u", google_sub="s", email="e@x", display_name="e"))
        for sha, state in [("a" * 64, "pending"), ("b" * 64, "done"), ("c" * 64, "failed"),
                           ("d" * 64, "pending")]:
            db.add(AudioBlob(sha256=sha, bytes=1, ext="wav", analysis_state=state))
        db.commit()
    q = jobs.JobQueue(name="analysis")
    gate = parked(q)
    made: list[str] = []
    n = jobs.reenqueue_pending(engine, q, lambda sha: (lambda: made.append(sha)))
    assert n == 2
    gate.release.set()
    assert q.wait_idle(WAIT)
    assert sorted(made) == ["a" * 64, "d" * 64]


def test_reenqueue_ignores_the_per_user_cap(engine):
    """Backfill has no user: 6 pending blobs must all be queued, not 4."""
    with Session(engine) as db:
        for i in range(6):
            db.add(AudioBlob(sha256=f"{i:064d}", bytes=1, ext="wav"))
        db.commit()
    q = jobs.JobQueue(name="analysis")
    gate = parked(q)
    assert jobs.reenqueue_pending(engine, q, lambda sha: (lambda: None)) == 6
    gate.release.set()
    assert q.wait_idle(WAIT)


def test_analyze_blob_stores_what_it_measured_and_marks_done(engine, tmp_path, monkeypatch):
    import numpy as np

    from woodshed.hosted import media
    from woodshed.hosted.storage.blobs import blob_path

    sha = "e" * 64
    with Session(engine) as db:
        db.add(AudioBlob(sha256=sha, bytes=4, ext="wav"))
        db.commit()
    path = blob_path(tmp_path, sha)
    path.parent.mkdir(parents=True)
    path.write_bytes(b"RIFF")
    t = np.arange(22050 * 2) / 22050
    monkeypatch.setattr(media, "decode_mono",
                        lambda *_a, **_k: ((0.5 * np.sin(2 * np.pi * 440 * t)).astype("f4"), 22050))
    jobs.analyze_blob(engine, tmp_path, sha, tempo_fn=lambda _p: None)
    import json

    with Session(engine) as db:
        blob = db.get(AudioBlob, sha)
        assert blob.analysis_state == "done"
        measured = json.loads(blob.measured_json)
    assert measured["peak_dbfs"] == pytest.approx(-6.02, abs=0.1)
    assert "lufs" in measured and measured["bpm"] is None
    assert (tmp_path / "cache" / "peaks" / f"{sha}.json").is_file()


def test_analyze_blob_marks_failed_with_the_reason(engine, tmp_path, monkeypatch):
    from woodshed.errors import WoodshedError
    from woodshed.hosted import media

    sha = "f" * 64
    with Session(engine) as db:
        db.add(AudioBlob(sha256=sha, bytes=4, ext="wav"))
        db.commit()

    def broken(*_a, **_k):
        raise WoodshedError("ffmpeg could not decode")

    monkeypatch.setattr(media, "decode_mono", broken)
    jobs.analyze_blob(engine, tmp_path, sha, tempo_fn=lambda _p: None)
    with Session(engine) as db:
        blob = db.get(AudioBlob, sha)
        assert blob.analysis_state == "failed"
        assert "ffmpeg could not decode" in blob.analysis_error
