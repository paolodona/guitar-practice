"""Reps and progress (docs/09 task 2.6): the ledger over HTTP.

`reps` is append-only (DB triggers) and the only irreplaceable table, so this router has
no UPDATE or DELETE path: a retraction is just another row with `retracted=1` and
`retracts=<id>`, and `ledger.resolve` applies it on read, exactly as for `reps.jsonl`.
Every number is an aggregate computed per request by the *unchanged* pure modules
(`practice.progress`, `practice.song_readiness`) over `ledger.Rep`s built by
`domain.rep_from_row`; nothing is summarised into another table.

* `POST /reps`: the client supplies the id (uuid hex). Re-posting an id I already own is a
  no-op 200 (`duplicate: true`), so an offline queue can retry blindly. An id that belongs
  to another user is 409 and reveals nothing else. A new row is 201.
* Authorization is `access.require_rep_append`: the song must be readable by me *now* and
  `section` must be one of my sections or a key already in my ledger. A retried duplicate
  is checked first, so it stays idempotent even after access closes.
* `setlist` is stored only if I am currently a member of that live setlist; otherwise it
  is dropped to NULL rather than failing the rep (the rep matters more than the tag, and
  the column is a foreign key).
* `GET /songs/{id}/progress` is `server.py`'s `_progress` payload plus `readiness`.
"""

from __future__ import annotations

import math
from datetime import datetime

from fastapi import APIRouter, Depends, Query, Response
from pydantic import AliasChoices, BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from woodshed import ledger, manifest, practice

from .. import access, domain
from ..auth.deps import CurrentUser, Db, require_same_origin
from ..db import models
from ..errors import ApiError

router = APIRouter(tags=["reps"], dependencies=[Depends(require_same_origin)])

#: Ceiling on the readiness window; see `server.py`'s `_progress_weeks`.
MAX_PROGRESS_WEEKS = 520
SOURCES = ("midi", "keyboard", "ui", "auto")
MAX_SPEED_PCT = 300.0
MAX_SEMITONES = 24


class RepBody(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    song: str
    section: str
    t: str | None = None
    speed: float
    semitones: int = 0
    # "pass" is the wire key (docs/02-data-model.md); "passed" is accepted too.
    passed: bool = Field(False, validation_alias=AliasChoices("pass", "passed"))
    clean: bool = False
    loop_s: float = 0.0
    setlist: str | None = None
    source: str = "ui"
    retracted: bool = False
    retracts: str | None = None
    # "Go back to" (2026-12-22): a mark, not a rep -- see `ledger.Rep.rewind_to`.
    rewind_to: float | None = None


def _utc_stamp() -> str:
    return practice._utcnow().isoformat().replace("+00:00", "Z")


def _checked_t(t: str | None) -> str:
    """The rep's timestamp. It must be timezone-aware: `ledger`/`practice` compare these
    across reps, and a naive one would raise on the first aware neighbour."""
    if t is None:
        return _utc_stamp()
    try:
        parsed = datetime.fromisoformat(t.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ApiError(400, f"t is not an ISO-8601 timestamp: {t!r}") from exc
    if parsed.tzinfo is None:
        raise ApiError(400, f"t needs a timezone (e.g. a trailing 'Z'): {t!r}")
    return t


def _validate(body: RepBody) -> str:
    if not (math.isfinite(body.speed) and 0 < body.speed <= MAX_SPEED_PCT):
        raise ApiError(400, f"speed must be above 0 and at most {MAX_SPEED_PCT:g}")
    if abs(body.semitones) > MAX_SEMITONES:
        raise ApiError(400, f"semitones must be within +/-{MAX_SEMITONES}")
    if not (math.isfinite(body.loop_s) and 0 <= body.loop_s <= 86400):
        raise ApiError(400, "loop_s must be between 0 and 86400")
    if body.source not in SOURCES:
        raise ApiError(400, f"source must be one of {', '.join(SOURCES)}")
    if body.retracted and not body.retracts:
        raise ApiError(400, "a retraction needs 'retracts': the id of the rep it undoes")
    is_a_rep = body.passed or body.clean or body.retracted or body.loop_s
    if body.rewind_to is not None and (is_a_rep or body.speed != body.rewind_to):
        raise ApiError(400, "a 'go back to' mark is not a rep: pass, clean and retracted false, "
                            "loop_s 0, and speed equal to rewind_to")
    return _checked_t(body.t)


def _live_setlist_id(db: Session, user: models.User, setlist_id: str | None) -> str | None:
    if not setlist_id:
        return None
    try:
        return access.get_member_setlist(db, user, setlist_id).id
    except ApiError:
        return None


def _existing(db: Session, user: models.User, rep_id: str) -> dict | None:
    row = db.get(models.Rep, rep_id)
    if row is None:
        return None
    if row.user_id != user.id:
        raise ApiError(409, "id_in_use")
    return {"id": rep_id, "duplicate": True}


@router.post("/reps", status_code=201)
def post_rep(body: RepBody, response: Response, db: Db, user: CurrentUser) -> dict:
    t = _validate(body)
    if (dup := _existing(db, user, body.id)) is not None:
        response.status_code = 200
        return dup
    access.require_rep_append(db, user, body.song, body.section)
    row = domain.rep_to_row(
        ledger.Rep(
            id=body.id, t=t, song=body.song, section=body.section, speed=body.speed,
            semitones=body.semitones, passed=body.passed, clean=body.clean,
            loop_s=body.loop_s, setlist=_live_setlist_id(db, user, body.setlist),
            source=body.source,  # type: ignore[arg-type]
            retracted=body.retracted, retracts=body.retracts if body.retracted else None,
            rewind_to=body.rewind_to,
        ),
        user_id=user.id,
    )
    db.add(row)
    try:
        db.commit()
    except IntegrityError:
        # Two concurrent posts of one id: the loser is the duplicate.
        db.rollback()
        if (dup := _existing(db, user, body.id)) is not None:
            response.status_code = 200
            return dup
        raise
    return {"id": body.id, "duplicate": False}


# progress -------------------------------------------------------------------


def load_my_reps(db: Session, user: models.User, song_id: str) -> list[ledger.Rep]:
    """My ledger for one song, retractions included, oldest first (file order).
    Reusable by anything that needs resolved reps (the song payload's starting speed)."""
    rows = db.exec(
        select(models.Rep)
        .where(models.Rep.user_id == user.id, models.Rep.song_id == song_id)
        .order_by(models.Rep.t, models.Rep.received_at)
    ).all()
    return [domain.rep_from_row(r) for r in rows]


def load_my_song(db: Session, user: models.User, song: models.Song) -> manifest.Song:
    """`manifest.Song` as *I* see it: my sections, my practice defaults, my cues."""
    sections = db.exec(
        select(models.Section).where(
            models.Section.user_id == user.id, models.Section.song_id == song.id
        )
    ).all()
    settings = db.get(models.UserSongSettings, (user.id, song.id))
    cues = db.exec(
        select(models.Cue).where(models.Cue.user_id == user.id, models.Cue.song_id == song.id)
    ).all()
    blob = db.get(models.AudioBlob, song.blob_sha256) if song.blob_sha256 else None
    return domain.song_from_rows(song, sections=sections, settings=settings, cues=cues, blob=blob)


def parse_weeks(raw: str | None, reps: list[ledger.Rep], now: datetime) -> int:
    """The readiness window in weeks (ported from `server.py`): junk falls back to the
    default, `all`/<=0 reaches back to the oldest rep, anything huge is capped."""
    raw = raw or ""
    try:
        weeks = int(float(raw))
    except (ValueError, OverflowError):
        weeks = 0 if raw.strip().lower() == "all" else practice.PROGRESS_WEEKS
    if weeks > 0:
        return min(weeks, MAX_PROGRESS_WEEKS)
    oldest = min((r.t for r in reps), default=None)
    if oldest is None:
        return practice.PROGRESS_WEEKS
    days = (now - datetime.fromisoformat(oldest.replace("Z", "+00:00"))).days
    return max(1, math.ceil(days / 7))


def _totals(t: ledger.Totals) -> dict:
    return {"passes": t.passes, "cleans": t.cleans, "minutes": t.minutes}


def progress_payload(song: manifest.Song, reps: list[ledger.Rep], *, weeks: str | None,
                     now: datetime | None = None) -> dict:
    now = now or practice._utcnow()
    result = practice.progress(song, reps, now=now, weeks=parse_weeks(weeks, reps, now))
    readiness = practice.song_readiness(song, ledger.resolve(reps), song.practice)
    return {
        "slug": result.slug,
        "title": result.title,
        "artist": result.artist,
        "weeks": result.weeks,
        "readiness": {
            "ratio": readiness.ratio,
            "intervals": [
                {"start_s": i.start_s, "end_s": i.end_s, "span_id": i.span_id,
                 "reached": i.reached}
                for i in readiness.intervals
            ],
        },
        "readiness_series": [[d.isoformat(), v] for d, v in result.readiness_series],
        "totals": _totals(result.totals),
        "week": _totals(result.week),
        "rungs_gained": result.rungs_gained,
        "sections": [
            {
                "id": s.id, "name": s.name, "target_speed": s.target_speed, "reps": s.reps,
                "cleans": s.cleans, "minutes": s.minutes, "best_sustained": s.best_sustained,
                "reached": s.reached, "last_speed": s.last_speed,
                "last_practised": (
                    None if s.last_practised is None else s.last_practised.isoformat()
                ),
                "days_since": s.days_since, "cold": s.cold,
                "series": [[d.isoformat(), v] for d, v in s.series],
            }
            for s in result.sections
        ],
    }


@router.get("/songs/{song_id}/progress")
def get_progress(song_id: str, db: Db, user: CurrentUser,
                 weeks: str | None = Query(default=None)) -> dict:
    song = access.get_readable_song(db, user, song_id)
    return progress_payload(load_my_song(db, user, song), load_my_reps(db, user, song_id),
                            weeks=weeks)


__all__ = ["load_my_reps", "load_my_song", "progress_payload", "router"]
