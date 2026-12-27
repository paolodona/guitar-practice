"""The fretboard trainer over HTTP. The rules are `woodshed.fretboard`'s; this only reads and
appends my own rows (nobody else's are ever visible, so there is nothing to authorize beyond
being signed in).

* `GET /fretboard`: everything the screen draws, replayed from my answers on one instrument:
  `?instrument=`, or else the one in my settings.
* `POST /fretboard/answers`: one note found. The client supplies the id, so a retry after a lost
  connection is a no-op 200, exactly as `POST /reps`. An id that is someone else's is a 409.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from woodshed import fretboard
from woodshed.tuning import KNOWN_TUNINGS

from ..auth.deps import CurrentUser, Db, require_same_origin
from ..db import models
from ..errors import ApiError
from .reps import _checked_t
from .settings_api import settings_payload

router = APIRouter(tags=["fretboard"], dependencies=[Depends(require_same_origin)])


class AnswerBody(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    round: str = Field(min_length=1, max_length=64)
    t: str | None = None
    string: int
    fret: int
    seconds: float = Field(ge=0, le=3600, allow_inf_nan=False)
    missed: bool = False
    source: Literal["mic", "tap"]
    tuning: str | None = None
    instrument: str = fretboard.GUITAR


def _known(instrument: str) -> str:
    if instrument not in fretboard.INSTRUMENTS:
        raise ApiError(400, f"instrument must be one of {', '.join(fretboard.INSTRUMENTS)}")
    return instrument


def _answers(db: Session, user: models.User, instrument: str) -> list[fretboard.Answer]:
    rows = db.exec(select(models.FretAnswer).where(models.FretAnswer.user_id == user.id,
                                                  models.FretAnswer.instrument == instrument)
                   .order_by(models.FretAnswer.t, models.FretAnswer.received_at))
    return [fretboard.Answer(string=r.string, fret=r.fret, t=datetime.fromisoformat(r.t),
                             seconds=r.seconds, missed=bool(r.missed), round=r.round_id)
            for r in rows]


@router.get("/fretboard")
def get_fretboard(db: Db, user: CurrentUser, instrument: str | None = None) -> dict:
    if instrument is None:
        instrument = settings_payload(user)["fretboard"]["instrument"]
    answers = _answers(db, user, _known(instrument))
    return fretboard.state(answers, datetime.now(UTC), instrument)


def _duplicate(db: Session, user: models.User, answer_id: str) -> dict | None:
    row = db.get(models.FretAnswer, answer_id)
    if row is None:
        return None
    if row.user_id != user.id:
        raise ApiError(409, "id_in_use")
    return {"id": answer_id, "duplicate": True}


@router.post("/fretboard/answers", status_code=201)
def post_answer(body: AnswerBody, response: Response, db: Db, user: CurrentUser) -> dict:
    if not fretboard.is_position(body.string, body.fret, _known(body.instrument)):
        raise ApiError(400, "that string has no such fret in this trainer")
    if body.tuning is not None and body.tuning not in KNOWN_TUNINGS:
        raise ApiError(400, f"tuning must be one of {', '.join(KNOWN_TUNINGS)}")
    t = _checked_t(body.t)
    user_id = user.id
    if (dup := _duplicate(db, user, body.id)) is not None:
        response.status_code = 200
        return dup
    db.add(models.FretAnswer(
        id=body.id, user_id=user_id, round_id=body.round, t=t, string=body.string,
        fret=body.fret, seconds=body.seconds, missed=int(body.missed), source=body.source,
        tuning=body.tuning, instrument=body.instrument))
    try:
        db.commit()
    except IntegrityError:  # the same id, posted twice at once
        db.rollback()
        if (dup := _duplicate(db, user, body.id)) is None:
            raise
        response.status_code = 200
        return dup
    return {"id": body.id, "duplicate": False}
