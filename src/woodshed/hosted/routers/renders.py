"""Renders (docs/09 sections 5.2-5.4; task 2.8, the interim endpoint).

* `GET /songs/{song_id}/sections/{key}/render?speed=&shift=[&codec=flac][&warm=1]` -- the old
  `server.py::_render`, ported. `200 {url, key}` when the file exists, `202 {rendering, key, ahead}`
  while it is being built, `204` for a `warm=1` hit (the practice screen asks at mount, before
  play, and must not be sent audio it will ask for again). A hit also queues the next ladder
  rung (`render.plan_ahead`'s guess) at the lowest priority.
* `GET /renders/{key}` -- the file itself: Range-served, `private, max-age=31536000,
  immutable`. The key names the content, so the URL never changes meaning.

The key (`render.render_key`) is content-addressed and carries no user, song or section id:
two members whose spans match share one key and one file. Because a key is therefore not a
secret, `/renders/{key}` is authorized by the blob it was made from (`access.
require_blob_readable`), not by the key.

Interim, as the task says: FLAC only (`codec=opus` is 422 until task 4.x), one `RenderRunner`
(one rubberband at a time), files under `<data>/cache/renders/` with a `cache_entries` row,
and no LRU or per-user queue cap yet. Speeds must be on the grid (multiples of 2.5 in
[25, 150]) and shifts integers in [-6, 6]; anything else is a 422 and the client stays on
the real-time engine, which is what bounds the key space.

The render itself is `render_job`, a module attribute so tests (and later the job queue)
can replace it; the heavy work stays inside `woodshed.render`.
"""

from __future__ import annotations

import functools
import math
import re
import subprocess
import threading
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse, Response
from sqlmodel import Session, select

from woodshed import ladder
from woodshed import render as render_module
from woodshed.clock import pre_roll_seconds
from woodshed.errors import WoodshedError
from woodshed.ladder import LadderConfig
from woodshed.manifest import effective_pre_roll_beats
from woodshed.render import RenderSpec, render_key
from woodshed.tools import locate_tool

from .. import access, domain, media
from ..auth.deps import CurrentUser, Db
from ..db.models import AudioBlob, CacheEntry, Section, Song, User, UserSongSettings
from ..errors import ApiError
from ..jobs import JobQueue, QueueFull
from ..storage import cache
from ..storage.blobs import blob_path

router = APIRouter(tags=["renders"])

SPEED_MIN, SPEED_MAX, SPEED_GRID = 25.0, 150.0, 2.5
SHIFT_MAX = 6
CODECS = ("flac",)
_EXT = {"flac": "flac"}
_KEY_RE = re.compile(r"^[0-9a-f]{32}$")

# Priorities (docs/09 section 5.3): someone is waiting < warm < plan-ahead.
WAITING, WARM, AHEAD = 0, 1, 2

_runner_lock = threading.Lock()


def runner(request: Request) -> JobQueue:
    """One queue per app, created on first use (its worker threads start lazily)."""
    state = request.app.state
    with _runner_lock:
        if getattr(state, "render_runner", None) is None:
            state.render_runner = JobQueue(workers=state.settings.render_workers, name="render")
        return state.render_runner


# replaceable seams ---------------------------------------------------------------------------


@functools.cache
def rubberband_version() -> str:
    """The binary's own version string: part of the key, because a different build can
    produce different bytes. Empty when it cannot be asked (the render then fails loudly)."""
    try:
        out = subprocess.run([locate_tool("rubberband").path, "--version"],
                             capture_output=True, check=False, timeout=10)
    except (WoodshedError, OSError, subprocess.SubprocessError):
        return ""
    lines = (out.stdout or out.stderr).decode("utf-8", "replace").strip().splitlines()
    return lines[0] if lines else ""


def render_job(spec: RenderSpec, source: Path, dest: Path) -> Path:
    return render_module.render_clip(spec, source, dest, label="section")


# validation ----------------------------------------------------------------------------------


def _invalid(field: str, message: str) -> ApiError:
    return ApiError(422, "invalid", fields=[{"field": field, "message": message}])


def parse_speed(raw: str) -> float:
    try:
        speed = float(raw)
    except ValueError:
        raise _invalid("speed", "not a number") from None
    on_grid = (math.isfinite(speed) and SPEED_MIN <= speed <= SPEED_MAX
               and math.isclose(speed / SPEED_GRID, round(speed / SPEED_GRID), abs_tol=1e-9))
    if not on_grid:
        raise _invalid("speed", f"must be a multiple of {SPEED_GRID:g} in "
                                f"[{SPEED_MIN:g}, {SPEED_MAX:g}]")
    return round(speed / SPEED_GRID) * SPEED_GRID


def parse_shift(raw: str) -> int:
    try:
        shift = int(raw)
    except ValueError:
        raise _invalid("shift", "not an integer") from None
    if abs(shift) > SHIFT_MAX:
        raise _invalid("shift", f"must be within +/-{SHIFT_MAX}")
    return shift


# the spec ------------------------------------------------------------------------------------


class _Target:
    """Everything a render of one of *my* sections needs, resolved once per request."""

    def __init__(self, db: Session, user: User, song: Song, blob: AudioBlob, row: Section):
        settings = db.get(UserSongSettings, (user.id, song.id))
        self.song = domain.song_from_rows(song, sections=[row], settings=settings, blob=blob)
        self.section = self.song.sections[0]
        self.blob = blob
        self.pre_roll_s = pre_roll_seconds(
            effective_pre_roll_beats(self.song, self.section), self.song.tempo.bpm)

    def spec(self, speed_pct: float, shift: int, codec: str) -> RenderSpec:
        return RenderSpec(
            blob_sha256=self.blob.sha256,
            start_s=self.section.start_s, end_s=self.section.end_s,
            pre_roll_s=self.pre_roll_s, crossfade_ms=self.song.practice.loop_crossfade_ms,
            pre_roll_every_pass=self.song.practice.pre_roll_every_pass,
            speed_pct=speed_pct, shift=shift, codec=codec,
            rubberband_version=rubberband_version(),
        )

    def next_rung(self, speed_pct: float) -> float | None:
        practice, section = self.song.practice, self.section
        cfg = LadderConfig(
            start_speed=(section.start_speed if section.start_speed is not None
                         else practice.start_speed),
            ladder_step=(section.ladder_step if section.ladder_step is not None
                         else practice.ladder_step),
            reps_to_advance=(section.reps_to_advance if section.reps_to_advance is not None
                             else practice.reps_to_advance),
            target_speed=section.target_speed,
        )
        return next((r for r in ladder.rungs(cfg) if r > speed_pct), None)


def _dest(data_dir: Path, key: str, codec: str) -> Path:
    return data_dir / "cache" / "renders" / f"{key}.{_EXT[codec]}"


def _job(engine, data_dir: Path, spec: RenderSpec, source: Path, dest: Path,
         cap_gb: float = 6):
    """The queued callable: render, index the file (the row is what `/renders/{key}`
    authorizes through, so a file without one is unreachable, not unsafe), then evict down to
    the cap, never the file just made."""

    def run() -> None:
        render_job(spec, source, dest)
        key = render_key(spec)
        with Session(engine) as db:
            media._register(db, key, "render", spec.blob_sha256, data_dir, dest)
            cache.evict(db, data_dir, cache.cap_bytes(cap_gb), keep=[key])

    return run


# endpoints -----------------------------------------------------------------------------------


@router.get("/songs/{song_id}/sections/{section_key}/render")
def get_render(song_id: str, section_key: str, request: Request, db: Db, user: CurrentUser,
               speed: str = "100", shift: str = "0", codec: str = "flac",
               warm: str = "0") -> Response:
    song = access.get_readable_song(db, user, song_id)
    blob = db.get(AudioBlob, song.blob_sha256) if song.blob_sha256 else None
    row = db.exec(select(Section).where(Section.user_id == user.id, Section.song_id == song.id,
                                        Section.key == section_key)).first()
    if blob is None or row is None:
        raise access.not_found()
    speed_pct, semitones = parse_speed(speed), parse_shift(shift)
    if codec not in CODECS:
        raise _invalid("codec", f"expected one of {', '.join(CODECS)}")

    settings = request.app.state.settings
    data_dir = Path(settings.data_dir)
    jobs = runner(request)
    target = _Target(db, user, song, blob, row)
    spec = target.spec(speed_pct, semitones, codec)
    key = render_key(spec)
    dest = _dest(data_dir, key, codec)
    source = blob_path(data_dir, blob.sha256)
    engine = request.app.state.engine
    cap_gb = settings.render_cache_gb

    if dest.is_file():
        media._register(db, key, "render", blob.sha256, data_dir, dest)
        cache.touch(db, key)
        ahead = target.next_rung(speed_pct)
        if ahead is not None and _on_grid(ahead):
            ahead_spec = target.spec(ahead, semitones, codec)
            ahead_dest = _dest(data_dir, render_key(ahead_spec), codec)
            if not ahead_dest.is_file():  # a guess never sits in front of a render being awaited
                try:
                    jobs.submit(render_key(ahead_spec),
                                _job(engine, data_dir, ahead_spec, source, ahead_dest, cap_gb),
                                priority=AHEAD, user_id=user.id)
                except QueueFull:
                    pass  # only a guess: never worth a 429 on a render that already exists
        if warm == "1":
            return Response(status_code=204, headers={"Cache-Control": "no-store"})
        return JSONResponse({"key": key, "url": f"/api/v1/renders/{key}"})

    try:
        jobs.submit(key, _job(engine, data_dir, spec, source, dest, cap_gb),
                    priority=WARM if warm == "1" else WAITING, user_id=user.id)
    except QueueFull as full:
        return JSONResponse({"error": "queue_full"}, status_code=429,
                            headers={"Retry-After": str(full.retry_after),
                                     "Cache-Control": "no-store"})
    error = jobs.error(key)
    if error:
        raise ApiError(500, "render_failed", detail=error)
    return JSONResponse({"rendering": True, "key": key, "ahead": jobs.ahead_of(key)},
                        status_code=202)


def _on_grid(speed: float) -> bool:
    try:
        parse_speed(repr(speed))
    except ApiError:
        return False
    return True


@router.get("/renders/{key}")
def get_render_file(key: str, request: Request, db: Db, user: CurrentUser,
                    range_: Annotated[str | None, Header(alias="Range")] = None) -> Response:
    if not _KEY_RE.match(key):
        raise access.not_found()
    entry = db.get(CacheEntry, key)
    if entry is None or entry.kind != "render":
        raise access.not_found()
    access.require_blob_readable(db, user, entry.blob_sha256)
    path = Path(request.app.state.settings.data_dir) / entry.rel_path
    if not path.is_file():
        raise access.not_found()
    cache.touch(db, key)
    # The key IS the content's name, so this URL can never change meaning: always immutable.
    return media.serve_file(path, "audio/flac", range_, media.IMMUTABLE)
