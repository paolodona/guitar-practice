"""Job queue v2 (docs/09 section 5.3, task 4.2).

One `JobQueue` is one set of worker threads draining a priority heap. The app makes two:

* the **render** queue, `workers=PRACTICE_RENDER_WORKERS` (default 1: six concurrent
  rubberbands each took six times as long, measured 2026-09-11), and
* the **analysis** queue, always one worker, whose jobs are *subprocesses*
  (`python -m woodshed.hosted.jobs analyze <sha>`, under `nice -n 10`) so librosa's few
  hundred MB go back to the OS when each one exits. It never runs in the uvicorn process.

Rules, all of them tested against fake jobs:

* **Priority** 0 someone is waiting, 1 warm, 2 plan-ahead, 3 backfill; lower first, FIFO
  within a tier. A deduped submit at a better priority *promotes* the queued job.
* **Dedup by key**: a key already queued or running is not queued again (`submit` -> False).
  The key is the cache key, so ten members warming one `full_song` rung start one job.
* **Fairness**: at most `per_user_cap` (4) *queued* jobs per user **per class**; one more raises
  `QueueFull` (the router turns it into 429 + `Retry-After: 5`). The classes are *waiting*
  (priority 0: someone asked for it) and *speculative* (warm, plan-ahead, backfill: a guess).
  They are counted apart so a screen that queued four guesses can never get the render the
  user then actually asked for refused (found live 2026-12-21). Running jobs and deduped
  submits do not count, and a submit with no `user_id` (backfill) is never capped.
* **Restart**: the queue is in memory because it only holds derived work. Pending analyses are
  the exception: `reenqueue_pending` re-queues every blob still `analysis_state='pending'`.

`RenderRunner`'s `ensure_started` / `in_progress` / `error` surface is kept so the interim
router wiring did not have to change shape.

Layering: stdlib + sqlmodel only at module top level; numpy/ffmpeg/librosa are reached only
inside `analyze_blob`, which is what the subprocess runs.
"""

from __future__ import annotations

import heapq
import itertools
import json
import shutil
import subprocess
import sys
import threading
from collections.abc import Callable
from pathlib import Path

from sqlalchemy import Engine
from sqlmodel import Session, select

from .db.models import AudioBlob

WAITING, WARM, AHEAD, BACKFILL = 0, 1, 2, 3
RETRY_AFTER_S = 5
NICE_LEVEL = 10


class QueueFull(Exception):
    """The user already has `per_user_cap` jobs queued. Surface as 429 + Retry-After."""

    def __init__(self, user_id: str | None, retry_after: int = RETRY_AFTER_S) -> None:
        super().__init__(f"queue full for {user_id}")
        self.user_id = user_id
        self.retry_after = retry_after


class JobQueue:
    def __init__(self, *, workers: int = 1, per_user_cap: int = 4, name: str = "jobs",
                 after_job: Callable[[str, bool], None] | None = None) -> None:
        self.name = name
        self._workers = max(1, workers)
        self._cap = per_user_cap
        self._after_job = after_job
        self._lock = threading.Lock()
        self._wake = threading.Condition(self._lock)
        self._idle = threading.Condition(self._lock)
        self._heap: list[tuple[int, int, str]] = []
        #: key -> (priority, seq, fn, user_id): the live version of each queued key. A heap
        #: entry that no longer matches it (promoted, or already run) is skipped on pop.
        self._pending: dict[str, tuple[int, int, Callable[[], object], str | None]] = {}
        self._running: set[str] = set()
        self._errors: dict[str, str] = {}
        self._counter = itertools.count()
        self._threads: list[threading.Thread] = []

    # public -------------------------------------------------------------------------------

    def submit(self, key: str, fn: Callable[[], object], *, priority: int = WAITING,
               user_id: str | None = None) -> bool:
        """Queue *fn* unless *key* is already queued or running. True when newly queued."""
        with self._lock:
            if key in self._running:
                return False
            queued = self._pending.get(key)
            if queued is not None:
                if priority < queued[0]:  # someone now waits on what was only a guess
                    self._pending[key] = (priority, queued[1], queued[2], queued[3])
                    heapq.heappush(self._heap, (priority, queued[1], key))
                return False
            if user_id is not None and self._queued_for_locked(user_id, priority) >= self._cap:
                raise QueueFull(user_id)
            seq = next(self._counter)
            self._pending[key] = (priority, seq, fn, user_id)
            heapq.heappush(self._heap, (priority, seq, key))
            self._ensure_workers_locked()
            self._wake.notify()
            return True

    ensure_started = submit  # RenderRunner's name, kept for the router

    def ahead_of(self, key: str) -> int:
        """How many *queued* jobs will run before `key`: priority first, FIFO within a tier.
        0 for a job that is running (it has started) or unknown."""
        with self._lock:
            mine = self._pending.get(key)
            if mine is None:
                return 0
            return sum(1 for e in self._pending.values() if (e[0], e[1]) < (mine[0], mine[1]))

    def in_progress(self, key: str) -> bool:
        with self._lock:
            return key in self._pending or key in self._running

    def error(self, key: str) -> str | None:
        with self._lock:
            return self._errors.get(key)

    def queued_for(self, user_id: str) -> int:
        with self._lock:
            return self._queued_for_locked(user_id)

    def wait_idle(self, timeout: float | None = None) -> bool:
        """Block until nothing is queued or running (tests; no polling)."""
        with self._lock:
            return self._idle.wait_for(lambda: not self._pending and not self._running, timeout)

    # internals ----------------------------------------------------------------------------

    def _queued_for_locked(self, user_id: str, priority: int | None = None) -> int:
        """Jobs queued for `user_id`; with `priority`, only those in that job's class."""
        waiting = None if priority is None else priority == WAITING
        return sum(1 for entry in self._pending.values()
                   if entry[3] == user_id and (waiting is None or (entry[0] == WAITING) == waiting))

    def _ensure_workers_locked(self) -> None:
        while len(self._threads) < self._workers:  # lazy: an idle app costs no thread
            thread = threading.Thread(target=self._drain, daemon=True,
                                      name=f"{self.name}-{len(self._threads)}")
            self._threads.append(thread)
            thread.start()

    def _pop_locked(self) -> tuple[str, Callable[[], object]]:
        while True:
            while not self._heap:
                self._wake.wait()
            priority, seq, key = heapq.heappop(self._heap)
            entry = self._pending.get(key)
            if entry is None or entry[0] != priority or entry[1] != seq:
                continue  # stale: promoted, or already taken
            del self._pending[key]
            self._running.add(key)
            return key, entry[2]

    def _drain(self) -> None:
        while True:
            with self._lock:
                key, fn = self._pop_locked()
            ok = True
            message = None
            try:
                fn()
            except Exception as exc:  # noqa: BLE001 -- surfaced via error(), never kills a worker
                ok, message = False, str(exc)
            with self._lock:
                if message is None:
                    self._errors.pop(key, None)
                else:
                    self._errors[key] = message
            if self._after_job is not None:
                try:
                    self._after_job(key, ok)
                except Exception:  # noqa: BLE001 -- a bad hook must not stop the queue
                    pass
            with self._lock:
                self._running.discard(key)
                if not self._pending and not self._running:
                    self._idle.notify_all()


# analysis --------------------------------------------------------------------------------


def nice_prefix(platform: str = sys.platform,
                which: Callable[[str], str | None] = shutil.which) -> list[str]:
    """`nice -n 10` where it exists (the Linux VPS); nothing on Windows dev machines."""
    if platform.startswith("win") or which("nice") is None:
        return []
    return ["nice", "-n", str(NICE_LEVEL)]


def analysis_job(sha256: str, data_dir: Path, *, run=subprocess.run,
                 nice: list[str] | None = None) -> Callable[[], None]:
    """The queued callable: run `python -m woodshed.hosted.jobs analyze <sha>` to completion."""

    def job() -> None:
        argv = [*(nice_prefix() if nice is None else nice), sys.executable,
                "-m", "woodshed.hosted.jobs", "analyze", sha256]
        env_dir = str(data_dir)
        done = run(argv, capture_output=True, check=False, timeout=1800,
                   env=_env_with_data_dir(env_dir))
        if done.returncode != 0:
            tail = (done.stderr or b"").decode("utf-8", "replace").strip().splitlines()[-4:]
            raise RuntimeError(" | ".join(tail) or f"analysis exited {done.returncode}")

    return job


def _env_with_data_dir(data_dir: str) -> dict[str, str]:
    import os

    return {**os.environ, "PRACTICE_DATA_DIR": data_dir}


def enqueue_analysis(app, sha256: str, analysis_state: str) -> bool:
    """After an upload: queue the blob's analysis on `app.state.analysis_queue`, if the app
    has one (a real server does; a test that injects an engine does not) and the blob is still
    `pending`. Someone just uploaded, so it goes at `WAITING`. Never raises: a full or missing
    queue only means the startup `reenqueue_pending` picks the blob up later."""
    queue = getattr(app.state, "analysis_queue", None)
    if queue is None or analysis_state != "pending":
        return False
    try:
        return bool(queue.submit(f"analysis:{sha256}",
                                 analysis_job(sha256, Path(app.state.settings.data_dir)),
                                 priority=WAITING))
    except QueueFull:
        return False


def reenqueue_pending(engine: Engine, queue: JobQueue,
                      make_job: Callable[[str], Callable[[], object]]) -> int:
    """Startup: queue every blob still `analysis_state='pending'` at backfill priority.
    Returns how many were queued (no user, so the fairness cap never applies)."""
    with Session(engine) as db:
        shas = list(db.exec(select(AudioBlob.sha256).where(AudioBlob.analysis_state == "pending")))
    return sum(1 for sha in shas if queue.submit(f"analysis:{sha}", make_job(sha),
                                                 priority=BACKFILL))


def analyze_blob(engine: Engine, data_dir: Path, sha256: str, *, tempo_fn=None) -> None:
    """What the subprocess runs: peaks, integrated loudness and (if librosa is installed)
    tempo, recorded as a *declaration* in `measured_json`. Never raises: the outcome is
    `analysis_state` `done` or `failed` (+ `analysis_error`)."""
    from woodshed import loudness
    from woodshed.analyze import detect_tempo, librosa_available

    from . import media
    from .storage.blobs import blob_path

    source = blob_path(data_dir, sha256)
    try:
        samples, rate = media.decode_mono(source, 22050)
        lufs, peak_dbfs = loudness.measure(samples, rate)
        with Session(engine) as db:
            media.ensure_peaks(db, data_dir, sha256, source)
        if tempo_fn is None and librosa_available():
            tempo_fn = detect_tempo
        tempo = tempo_fn(source) if tempo_fn is not None else None
        measured = {"lufs": round(lufs, 2), "peak_dbfs": round(peak_dbfs, 2),
                    "bpm": tempo.bpm if tempo is not None else None,
                    "grid_offset_s": tempo.grid_offset_s if tempo is not None else None}
        state, error, payload = "done", None, json.dumps(measured)
    except Exception as exc:  # noqa: BLE001
        detail = getattr(exc, "body", {}).get("detail") if hasattr(exc, "body") else None
        state, error, payload = "failed", str(detail or exc)[:500], None
    with Session(engine) as db:
        blob = db.get(AudioBlob, sha256)
        if blob is not None:
            blob.analysis_state, blob.analysis_error = state, error
            if payload is not None:
                blob.measured_json = payload
            db.add(blob)
            db.commit()


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 2 or args[0] != "analyze":
        print("usage: python -m woodshed.hosted.jobs analyze <sha256>", file=sys.stderr)
        return 2
    from .db.session import make_engine
    from .settings import Settings

    settings = Settings()
    analyze_blob(make_engine(settings.db_path), Path(settings.data_dir), args[1])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
