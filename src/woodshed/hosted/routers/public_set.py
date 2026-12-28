"""`GET /set.json`: the band's setlist as data, to compare with rambass-live's `/set.json`.

The one setlist read without signing in, and the one exception to "every denial is a 404":
`PRACTICE_PUBLIC_SETLIST` names it (the oldest of that name, so a later namesake cannot take
its place). It names the fields it sends, one by one: never notes, people, reps or audio.
`shift` is what the setlist's OWNER hears (their override, else the entry, else derived). Both
apps send the same shape (`rambass-set/1`); tunings are semitones from E standard.
"""

from __future__ import annotations

from fastapi import APIRouter, Request, Response
from sqlmodel import select

from woodshed import tuning
from woodshed.errors import WoodshedError

from .. import setlist_ops
from ..auth.deps import Db
from ..db.models import Setlist, Song, User
from ..errors import ApiError
from .songs import _playback

router = APIRouter()


def _semitones(name: str | None) -> int | None:
    if not name:
        return None
    try:
        return tuning.pitch_of(name)
    except WoodshedError:
        return None


@router.get("/set.json")
def get_set(request: Request, response: Response, db: Db) -> dict:
    wanted = request.app.state.settings.public_setlist
    setlist = db.exec(
        select(Setlist)
        .where(Setlist.name == wanted, Setlist.deleted_at.is_(None))
        .order_by(Setlist.created_at)
    ).first() if wanted else None
    if setlist is None:
        raise ApiError(404, "not_found")
    owner = db.get(User, setlist.owner_id)
    songs = []
    for entry in setlist_ops.live_entries(db, setlist.id):
        song = db.get(Song, entry.song_id)
        if song is None or song.deleted_at is not None:
            continue
        shift = _playback(db, owner, song, (setlist, entry))[0]
        songs.append({
            "position": len(songs) + 1, "slug": song.legacy_slug, "title": song.title,
            "album": song.album, "shift": shift["value"], "shift_from": shift["source"],
            "gig_tuning": _semitones(setlist.tuning),
            "recording_tuning": _semitones(song.recording_tuning),
            "gig_key": None, "recording_key": None, "bpm": song.tempo_bpm or None,
        })
    response.headers["Cache-Control"] = "no-store"
    return {"format": "rambass-set/1", "source": "practice", "setlist": setlist.name,
            "songs": songs, "missing": []}
