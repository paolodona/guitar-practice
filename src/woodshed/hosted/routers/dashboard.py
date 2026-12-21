"""`GET /setlists/{id}/dashboard`: the dashboard's whole payload for one setlist, per user.

What `web/dashboard-data.js` composed from 2N+2 requests, built here in one pass from *my*
sections and *my* reps, with the same arithmetic the old `server.py::_setlist` used:

    {id, slug (= id), name, tuning, date, venue, version, role,
     weeks_to_gig, song_count, songs_at_target, needs_audio_count, total_duration_s,
     next_up: {song_slug (= song id), song_title, section_id, section_name, target_speed,
               score, gap, cold, gig, reached} | null,
     rows: [{slug (= song id), entry_id, title, artist, shift (int), needs_audio, readiness,
             section_count, sections_under_target, last_practised, is_cold, full_song_reps}]}

Decisions, so the port stays honest:

* **Pure read.** Unlike the song payload it never creates the lazy `full_song` section.
* `readiness` is measured against the setlist's `tempo_pct`-scaled targets, exactly like
  `GET /songs/{id}?setlist=` (`domain.scaled_target_speed`); `sections_under_target` and
  `next_up` use the real targets, as the client does today (owner question Q7 is open).
* `next_up` is `practice.next_up_from`; its weights are *my* `defaults` settings
  (`/me/settings`), and `is_next_gig` -- which `practice.next_up` took from every other
  setlist on disk -- is "this setlist's date is the soonest upcoming date among the live
  setlists I belong to".
* `weeks_to_gig` counts whole weeks in calendar days (UTC), floored at 0, `null` with no date.
* Setlist entries whose song was deleted are skipped (as `GET /setlists/{id}` does)."""

from __future__ import annotations

from datetime import UTC, date, datetime

from fastapi import APIRouter
from sqlmodel import Session, select

from woodshed import ledger, manifest, practice
from woodshed.config import Defaults

from .. import access, domain, setlist_ops
from ..auth.deps import CurrentUser, Db
from ..db.models import AudioBlob, Setlist, SetlistMember, Song, User
from . import reps as reps_router
from . import settings_api
from .songs import _playback, _setlist_context

router = APIRouter(prefix="/setlists", tags=["setlists"])


def _parse_date(text: str | None) -> date | None:
    try:
        return date.fromisoformat(text[:10]) if text else None
    except ValueError:
        return None


def _is_next_gig(db: Session, user: User, setlist: Setlist, today: date) -> bool:
    mine = _parse_date(setlist.date)
    if mine is None or mine < today:
        return False
    rows = db.exec(
        select(Setlist).join(SetlistMember, SetlistMember.setlist_id == Setlist.id)
        .where(SetlistMember.user_id == user.id, Setlist.deleted_at.is_(None))
    ).all()
    upcoming = [d for s in rows if (d := _parse_date(s.date)) is not None and d >= today]
    return bool(upcoming) and mine == min(upcoming)


def _cfg(user: User) -> Defaults:
    return Defaults.model_validate(settings_api.settings_payload(user)["defaults"])


def dashboard_payload(db: Session, user: User, setlist: Setlist,
                      now: datetime | None = None) -> dict:
    now = now or datetime.now(UTC)
    views: list[tuple[Song, manifest.Song]] = []
    rows: list[dict] = []
    songs_at_target = needs_audio_count = 0
    total_duration_s = 0.0
    all_reps: list[ledger.Rep] = []

    for entry in setlist_ops.live_entries(db, setlist.id):
        song = db.get(Song, entry.song_id)
        if song is None or song.deleted_at is not None:
            continue
        context = _setlist_context(db, user, song, setlist.id)
        shift, tempo_pct, _gain, _ = _playback(db, user, song, context)
        base = {"slug": song.id, "entry_id": entry.id, "title": song.title,
                "artist": song.artist, "shift": shift["value"]}
        blob = db.get(AudioBlob, song.blob_sha256) if song.blob_sha256 else None
        if blob is None:
            needs_audio_count += 1
            rows.append({**base, "needs_audio": True, "readiness": None, "section_count": 0,
                         "sections_under_target": 0, "last_practised": None,
                         "is_cold": False, "full_song_reps": 0})
            continue
        total_duration_s += blob.duration_s or 0.0
        mine = reps_router.load_my_song(db, user, song)
        reps = reps_router.load_my_reps(db, user, song.id)
        all_reps.extend(reps)
        views.append((song, mine))

        scaled = mine.model_copy(update={"sections": [
            s.model_copy(update={"target_speed": domain.scaled_target_speed(s.target_speed,
                                                                           tempo_pct)})
            for s in mine.sections]})
        readiness = practice.song_readiness(scaled, reps, mine.practice)
        counting = [s for s in mine.sections if s.counts_toward_readiness and not s.full_song]
        under = sum(1 for s in counting if practice.reached(reps, mine, s, mine.practice) < 1.0)
        if counting and under == 0:
            songs_at_target += 1
        last = ledger.last_practised(reps, song.id)
        is_cold = (last is not None
                   and (now - last).total_seconds() / 86400.0 > practice.COLD_DAYS
                   and readiness.ratio > practice.COLD_REACHED_THRESHOLD)
        full = next((s for s in mine.sections if s.full_song and s.id == "whole-song"),
                    next((s for s in mine.sections if s.full_song), None))
        rows.append({
            **base, "needs_audio": False, "readiness": readiness.ratio,
            "section_count": sum(1 for s in mine.sections if not s.full_song),
            "sections_under_target": under,
            "last_practised": last.isoformat() if last else None,
            "is_cold": is_cold,
            "full_song_reps": ledger.totals(reps, song.id, full.id).passes if full else 0,
        })

    next_up = None
    ranked = practice.next_up_from(
        [m for _, m in views], all_reps, _cfg(user), now=now,
        is_next_gig=_is_next_gig(db, user, setlist, now.date()))
    if ranked:
        top = ranked[0]
        top_song = next(m for _, m in views if m.slug == top.song_slug)
        top_section = next(s for s in top_song.sections if s.id == top.section_id)
        next_up = {
            "song_slug": top.song_slug, "song_title": top_song.title,
            "section_id": top.section_id, "section_name": top_section.name,
            "target_speed": top_section.target_speed, "score": top.score, "gap": top.gap,
            "cold": top.cold, "gig": top.gig, "reached": top.reached,
        }

    target = _parse_date(setlist.date)
    weeks_to_gig = None if target is None else max(0, (target - now.date()).days // 7)
    return {
        "id": setlist.id, "slug": setlist.id, "name": setlist.name, "tuning": setlist.tuning,
        "date": setlist.date, "venue": setlist.venue, "version": setlist.version,
        "role": "owner" if setlist.owner_id == user.id else "member",
        "weeks_to_gig": weeks_to_gig, "song_count": len(rows),
        "songs_at_target": songs_at_target, "needs_audio_count": needs_audio_count,
        "total_duration_s": total_duration_s, "next_up": next_up, "rows": rows,
    }


@router.get("/{setlist_id}/dashboard")
def get_dashboard(setlist_id: str, db: Db, user: CurrentUser) -> dict:
    return dashboard_payload(db, user, access.get_member_setlist(db, user, setlist_id))
