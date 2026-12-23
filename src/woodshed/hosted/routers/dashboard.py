"""`GET /setlists/{id}/dashboard`: the dashboard's whole payload for one setlist, per user.

What the browser used to compose from 2N+2 requests, built here in one pass from *my*
sections and *my* reps:

    {id, slug (= id), name, tuning, date, venue, version, role,
     weeks_to_gig, song_count, songs_at_target, needs_audio_count, total_duration_s,
     progress, parts, runs_done, runs_total, runs_target,
     freshness: {never_played, never_run, quiet},
     forecast: {remaining_minutes, pace_minutes_per_week, needed_minutes_per_week,
                ready_on, verdict},
     next_up: {song_slug (= song id), song_title, kind, section_id, section_name,
               target_speed, reached, freshness, last_run, score} | null,
     rows: [{slug (= song id), entry_id, title, artist, shift (int), needs_audio, progress,
             readiness, section_count, sections_under_target, last_practised, runs, last_run,
             freshness}]}

Decisions, so the port stays honest:

* **Pure read.** Unlike the song payload it never creates the lazy `full_song` section.
* Gig readiness (progress, runs, freshness, forecast, next up) is `woodshed.gig`; the run
  target is the setlist's (`runs_target`, default `gig.RUNS_TARGET`). Averages are over
  songs with a recording: one without cannot be practised and is counted separately.
* A setlist `tempo_pct` scales the section targets and the speed a run needs, exactly like
  `GET /songs/{id}?setlist=` (`domain.scaled_target_speed`); `sections_under_target` uses
  the real targets, as the client does today (owner question Q7 is open).
* `next_up`'s weights are *my* `defaults` settings (`/me/settings`).
* `weeks_to_gig` counts whole weeks in calendar days (UTC), floored at 0, `null` with no date.
* Setlist entries whose song was deleted are skipped (as `GET /setlists/{id}` does)."""

from __future__ import annotations

from dataclasses import asdict
from datetime import UTC, date, datetime

from fastapi import APIRouter
from sqlmodel import Session

from woodshed import gig, ledger, manifest, practice
from woodshed.config import Defaults

from .. import access, domain, setlist_ops
from ..auth.deps import CurrentUser, Db
from ..db.models import AudioBlob, Setlist, Song, User
from . import reps as reps_router
from . import settings_api
from .songs import _playback, _setlist_context

router = APIRouter(prefix="/setlists", tags=["setlists"])


def _parse_date(text: str | None) -> date | None:
    try:
        return date.fromisoformat(text[:10]) if text else None
    except ValueError:
        return None


def _cfg(user: User) -> Defaults:
    return Defaults.model_validate(settings_api.settings_payload(user)["defaults"])


def _iso(value: date | datetime | None) -> str | None:
    return value.isoformat() if value else None


def _mean(values: list[float]) -> float | None:
    return sum(values) / len(values) if values else None


def dashboard_payload(db: Session, user: User, setlist: Setlist,
                      now: datetime | None = None) -> dict:
    now = now or datetime.now(UTC)
    runs_target = setlist.runs_target or gig.RUNS_TARGET
    items: list[tuple[manifest.Song, gig.SongState, list[ledger.Rep]]] = []
    rows: list[dict] = []
    songs_at_target = needs_audio_count = 0
    total_duration_s = 0.0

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
            rows.append({**base, "needs_audio": True, "progress": None, "readiness": None,
                         "section_count": 0, "sections_under_target": 0,
                         "last_practised": None, "runs": 0, "last_run": None,
                         "freshness": None})
            continue
        total_duration_s += blob.duration_s or 0.0
        mine = reps_router.load_my_song(db, user, song)
        reps = reps_router.load_my_reps(db, user, song.id)

        scaled = mine.model_copy(update={"sections": [
            s.model_copy(update={"target_speed": domain.scaled_target_speed(s.target_speed,
                                                                           tempo_pct)})
            for s in mine.sections]})
        state = gig.song_state(
            scaled, reps, duration_s=blob.duration_s or 0.0, now=now, runs_target=runs_target,
            run_speed=domain.scaled_target_speed(gig.RUN_SPEED, tempo_pct))
        items.append((scaled, state, reps))

        counting = [s for s in mine.sections if s.counts_toward_readiness and not s.full_song]
        under = sum(1 for s in counting if practice.reached(reps, mine, s, mine.practice) < 1.0)
        if counting and under == 0:
            songs_at_target += 1
        rows.append({
            **base, "needs_audio": False, "progress": state.progress,
            "readiness": practice.song_readiness(scaled, reps, mine.practice).ratio,
            "section_count": sum(1 for s in mine.sections if not s.full_song),
            "sections_under_target": under,
            "last_practised": _iso(ledger.last_practised(reps, song.id)),
            "runs": state.runs, "last_run": _iso(state.last_run), "freshness": state.freshness,
        })

    states = [state for _, state, _ in items]
    target = _parse_date(setlist.date)
    forecast = asdict(gig.forecast(
        sum(s.remaining_minutes for s in states),
        [r for _, _, reps in items for r in reps], gig_date=target, now=now))
    forecast["ready_on"] = _iso(forecast["ready_on"])

    next_up = None
    best = gig.next_up(items, _cfg(user), now=now)
    if best:
        title = next(m.title for m, _, _ in items if m.slug == best.slug)
        next_up = {**asdict(best), "song_slug": best.slug, "song_title": title,
                   "last_run": _iso(best.last_run)}
        del next_up["slug"]

    weeks_to_gig = None if target is None else max(0, (target - now.date()).days // 7)
    return {
        "id": setlist.id, "slug": setlist.id, "name": setlist.name, "tuning": setlist.tuning,
        "date": setlist.date, "venue": setlist.venue, "version": setlist.version,
        "role": "owner" if setlist.owner_id == user.id else "member",
        "weeks_to_gig": weeks_to_gig, "song_count": len(rows),
        "songs_at_target": songs_at_target, "needs_audio_count": needs_audio_count,
        "total_duration_s": total_duration_s,
        "progress": _mean([s.progress for s in states]) or 0.0,
        "parts": _mean([s.parts for s in states if s.parts is not None]),
        "runs_done": sum(min(s.runs, runs_target) for s in states),
        "runs_total": runs_target * len(states), "runs_target": runs_target,
        "freshness": {k: sum(1 for s in states if s.freshness == k)
                      for k in ("never_played", "never_run", "quiet")},
        "forecast": forecast, "next_up": next_up, "rows": rows,
    }


@router.get("/{setlist_id}/dashboard")
def get_dashboard(setlist_id: str, db: Db, user: CurrentUser) -> dict:
    return dashboard_payload(db, user, access.get_member_setlist(db, user, setlist_id))
