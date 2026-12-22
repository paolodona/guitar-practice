"""Sections and cues (docs/09 task 2.5): *my* spans on a song I can read.

Ports `server.py`'s `_post_section` / `_post_patch_change` semantics onto rows:

* Positions are **source seconds** and spans overlap and nest; lane and ancestors are
  derived (`sections.assign_lanes` / `sections.ancestors`) on every response, never
  stored. Only an exact duplicate span, a malformed span, or one outside the audio is
  refused (`sections.validate`), and the whole set of *my* spans is validated, so an
  update to a section is checked against its siblings and never against itself.
* `section.key` is the id the ledger names (`domain.section_from_row`).
* Deleting the whole-song entry is refused (`manifest.ensure_deletable`); a delete never
  touches `reps`, whose `section_key` is deliberately not a foreign key.
* Every query is scoped by `user_id == me`; another user's spans on the same song are
  invisible here. The song must be readable *now* for every call, reads included.
* Cues are a per-user, per-song replace-the-list resource. `driver == "gx100"` cues carry
  `payload.patch`, validated with `gx100.memory_to_index` exactly as the local tool does,
  and are what `domain.song_from_rows` turns into `patch_changes`.
"""

from __future__ import annotations

import json
import math
import re

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import delete
from sqlmodel import Session, select

from woodshed import gx100, manifest, sections
from woodshed.errors import WoodshedError

from .. import access, domain
from ..auth.deps import CurrentUser, Db, require_same_origin
from ..db import models
from ..errors import ApiError

router = APIRouter(prefix="/songs", tags=["sections"], dependencies=[Depends(require_same_origin)])

KEY_RE = re.compile(r"^[A-Za-z0-9_\-]{1,64}$")
#: The fastest practice speed, in percent: web/ladder.js's MAX_SPEED_PCT, inside the render
#: grid (renders.py's SPEED_MAX). Above 100 on purpose: a solo or a song played faster than the
#: record (Paolo, 2026-12-22).
MAX_SPEED_PCT = 140.0
GX100_DRIVER = "gx100"


class SectionBody(BaseModel):
    name: str | None = None
    start_s: float
    end_s: float
    snapped: str = "free"
    target_speed: float = Field(100.0, gt=0, le=MAX_SPEED_PCT)
    start_speed: float | None = Field(None, gt=0, le=MAX_SPEED_PCT)
    ladder_step: float | None = None
    reps_to_advance: int | None = None
    notes: str | None = None
    counts_toward_readiness: bool = True
    lead_in_beats: int | None = None
    full_song: bool = False


class CueBody(BaseModel):
    at_s: float
    driver: str
    payload: dict = Field(default_factory=dict)


class CuesBody(BaseModel):
    cues: list[CueBody]


def _bad(exc: Exception) -> ApiError:
    return ApiError(400, str(exc))


def _duration(db: Session, song: models.Song) -> float | None:
    blob = db.get(models.AudioBlob, song.blob_sha256) if song.blob_sha256 else None
    return blob.duration_s if blob is not None else None


def _my_rows(db: Session, user: models.User, song_id: str) -> list[models.Section]:
    return list(
        db.exec(
            select(models.Section).where(
                models.Section.user_id == user.id, models.Section.song_id == song_id
            )
        ).all()
    )


def sections_payload(rows: list[models.Section]) -> dict:
    """`{"sections": [...]}` in `server.py`'s shape: each section with its derived `lane`
    and `ancestors`, in `(start_s, -duration)` order."""
    spans = [domain.section_from_row(r) for r in rows]
    lanes = sections.assign_lanes(spans)
    return {
        "sections": [
            {
                **s.model_dump(mode="json"),
                "lane": lanes[s.id],
                "ancestors": [a.id for a in sections.ancestors(spans, s.id)],
                # What an unset Start means, so a form shows it without a number of its own.
                "default_start_speed": manifest.default_start_speed(s),
            }
            for s in sections.order(spans)
        ]
    }


def _check_key(key: str) -> None:
    if not KEY_RE.match(key):
        raise ApiError(400, "section keys are 1-64 letters, digits, '-' or '_'")


@router.get("/{song_id}/sections")
def list_sections(song_id: str, db: Db, user: CurrentUser) -> dict:
    access.get_readable_song(db, user, song_id)
    return sections_payload(_my_rows(db, user, song_id))


@router.put("/{song_id}/sections/{key}")
def put_section(song_id: str, key: str, body: SectionBody, db: Db, user: CurrentUser) -> dict:
    song = access.get_readable_song(db, user, song_id)
    _check_key(key)
    rows = _my_rows(db, user, song_id)
    existing = next((r for r in rows if r.key == key), None)
    try:
        new = manifest.Section.model_validate(
            {"id": key, "name": body.name or key, **body.model_dump(exclude={"name"})}
        )
        others = [domain.section_from_row(r) for r in rows if r.key != key]
        sections.validate([*others, new], _duration(db, song))
    except (WoodshedError, ValueError) as exc:  # pydantic's ValidationError is a ValueError
        raise _bad(exc) from exc
    row = existing or models.Section(user_id=user.id, song_id=song_id, key=key, name=new.name,
                                     start_s=new.start_s, end_s=new.end_s)
    row.name = new.name
    row.start_s, row.end_s = new.start_s, new.end_s
    row.snapped = new.snapped
    row.target_speed = new.target_speed
    row.start_speed = new.start_speed
    row.ladder_step = new.ladder_step
    row.reps_to_advance = new.reps_to_advance
    row.notes = new.notes
    row.counts_toward_readiness = int(new.counts_toward_readiness)
    row.lead_in_beats = new.lead_in_beats
    row.full_song = int(new.full_song)
    row.updated_at = models.now_iso()
    db.add(row)
    db.commit()
    return sections_payload(_my_rows(db, user, song_id))


@router.delete("/{song_id}/sections/{key}")
def delete_section(song_id: str, key: str, db: Db, user: CurrentUser) -> dict:
    access.get_readable_song(db, user, song_id)
    rows = _my_rows(db, user, song_id)
    row = next((r for r in rows if r.key == key), None)
    if row is None:
        raise access.not_found()
    try:
        manifest.ensure_deletable(domain.section_from_row(row))
    except WoodshedError as exc:
        raise _bad(exc) from exc
    db.delete(row)
    db.commit()
    return sections_payload([r for r in rows if r.id != row.id])


# cues -----------------------------------------------------------------------


def _cue_json(row: models.Cue) -> dict:
    return {"at_s": row.at_s, "driver": row.driver, "payload": json.loads(row.payload_json)}


def _cues_payload(db: Session, user: models.User, song_id: str) -> dict:
    rows = db.exec(
        select(models.Cue)
        .where(models.Cue.user_id == user.id, models.Cue.song_id == song_id)
        .order_by(models.Cue.at_s, models.Cue.driver)
    ).all()
    return {"cues": [_cue_json(r) for r in rows]}


def _validate_cues(cues: list[CueBody]) -> None:
    seen: set[tuple[str, float]] = set()
    for cue in cues:
        if not math.isfinite(cue.at_s) or cue.at_s < 0:
            raise ApiError(400, f"cue at_s must be a finite number >= 0, got {cue.at_s}")
        if not cue.driver.strip():
            raise ApiError(400, "a cue needs a driver")
        if (cue.driver, cue.at_s) in seen:
            raise ApiError(400, f"duplicate cue: driver {cue.driver!r} at {cue.at_s}s")
        seen.add((cue.driver, cue.at_s))
        if cue.driver == GX100_DRIVER:
            patch = cue.payload.get("patch")
            if not isinstance(patch, str):
                raise ApiError(400, "a gx100 cue needs payload.patch, e.g. 'U03-2'")
            try:
                gx100.memory_to_index(patch)
            except WoodshedError as exc:
                raise _bad(exc) from exc


@router.get("/{song_id}/cues")
def list_cues(song_id: str, db: Db, user: CurrentUser) -> dict:
    access.get_readable_song(db, user, song_id)
    return _cues_payload(db, user, song_id)


@router.put("/{song_id}/cues")
def put_cues(song_id: str, body: CuesBody, db: Db, user: CurrentUser) -> dict:
    access.get_readable_song(db, user, song_id)
    _validate_cues(body.cues)
    # An explicit DELETE first: the unit of work would otherwise INSERT before it DELETEs
    # and trip UNIQUE (user, song, driver, at_s) when a cue keeps its position.
    db.execute(delete(models.Cue).where(models.Cue.user_id == user.id,
                                        models.Cue.song_id == song_id))
    for cue in body.cues:
        db.add(models.Cue(user_id=user.id, song_id=song_id, at_s=cue.at_s, driver=cue.driver,
                          payload_json=json.dumps(cue.payload, separators=(",", ":"))))
    db.commit()
    return _cues_payload(db, user, song_id)
