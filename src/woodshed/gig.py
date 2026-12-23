"""How far a setlist is from gig-ready (Paolo, 2026-12-23).

Each song is two halves. **Parts** is `practice.song_readiness` over my marked sections, as
before. **Runs** is how many times I have played it end to end, out of the setlist's target.
A run is any completed full-song pass at the setlist's speed or faster: clean or not, since
stopping halfway already logs nothing. A song with no sections is all runs.

**Freshness is kept apart from progress.** A bar that falls because of a week off would make
the forecast jump; progress says what has been built, freshness says what has gone quiet.

The forecast is in **minutes**, because that is what a person can act on. Runs left are exact
arithmetic; section work left is the speed rungs still to climb, which assumes no fluffed
reps and so runs low.

Everything is replayed from the ledger on each call. Nothing here is ever stored.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta

from woodshed import ledger, manifest, practice

RUNS_TARGET = 20
RUN_SPEED = 100.0
#: A song not played end to end for longer than this has "gone quiet".
QUIET_DAYS = 21
#: Pace is what I practised over this long ...
PACE_DAYS = 28
#: ... and is not guessed at all from less history than this.
MIN_HISTORY_DAYS = 14
#: A ready date further off than this is not worth printing.
MAX_FORECAST_DAYS = 3650
#: Parts below this are drilled before the song is suggested as a full run.
LEARN_BELOW = 0.8
#: Practising this much more than needed is "ahead", not merely "on track".
AHEAD_FACTOR = 1.3
WHOLE_SONG_ID = "whole-song"


@dataclass(frozen=True)
class SongState:
    parts: float | None  # None: no sections marked, so the song is all runs
    runs: int
    runs_target: int
    progress: float
    freshness: str  # never_played | never_run | quiet | fresh
    last_run: datetime | None
    remaining_minutes: float


@dataclass(frozen=True)
class Forecast:
    remaining_minutes: float
    pace_minutes_per_week: float | None
    needed_minutes_per_week: float | None
    ready_on: date | None
    verdict: str  # ready | ahead | on_track | behind | no_pace | no_gig | past


@dataclass(frozen=True)
class Suggestion:
    slug: str
    kind: str  # learn | run
    section_id: str
    section_name: str
    target_speed: float
    reached: float
    freshness: str
    last_run: datetime | None
    score: float


def _time(rep: ledger.Rep) -> datetime:
    return datetime.fromisoformat(rep.t.replace("Z", "+00:00"))


def _counting(song: manifest.Song) -> list[manifest.Section]:
    return [s for s in song.sections if s.counts_toward_readiness and not s.full_song]


def _runs(song: manifest.Song, reps: Iterable[ledger.Rep], run_speed: float) -> list[ledger.Rep]:
    whole = {s.id for s in song.sections if s.full_song} | {WHOLE_SONG_ID}
    return [r for r in ledger.resolve(reps)
            if r.song == song.slug and r.section in whole and r.passed
            and r.speed >= run_speed - 1e-6]


def _section_minutes(song: manifest.Song, section: manifest.Section,
                     reps: list[ledger.Rep]) -> float:
    """Playing time of the passes still needed to climb from my sustained speed to target."""
    cfg = song.practice
    needed = (section.reps_to_advance if section.reps_to_advance is not None
              else cfg.reps_to_advance)
    step = section.ladder_step if section.ladder_step is not None else cfg.ladder_step
    target = section.target_speed
    best = ledger.best_sustained_speed(reps, song.slug, section.id, needed)
    if best >= target or step <= 0:
        return 0.0
    speed = min(manifest.effective_start_speed(section), target)
    seconds = 0.0
    while True:
        if speed > best and speed > 0:
            seconds += needed * (section.end_s - section.start_s) / (speed / 100.0)
        if speed >= target:
            return seconds / 60.0
        speed = min(speed + step, target)


def song_state(
    song: manifest.Song,
    reps: Iterable[ledger.Rep],
    *,
    duration_s: float,
    now: datetime,
    runs_target: int = RUNS_TARGET,
    run_speed: float = RUN_SPEED,
) -> SongState:
    """One song for one person. `song` carries the targets the setlist asks for."""
    reps = list(reps)
    counting = _counting(song)
    parts = practice.song_readiness(song, reps, song.practice).ratio if counting else None
    runs = _runs(song, reps, run_speed)
    done = min(len(runs), runs_target) / runs_target
    progress = done if parts is None else (parts + done) / 2

    last_run = max((_time(r) for r in runs), default=None)
    if ledger.last_practised(reps, song.slug) is None:
        freshness = "never_played"
    elif last_run is None:
        freshness = "never_run"
    elif (now - last_run).total_seconds() > QUIET_DAYS * 86400:
        freshness = "quiet"
    else:
        freshness = "fresh"

    remaining = max(0, runs_target - len(runs)) * duration_s / (run_speed / 100.0) / 60.0
    remaining += sum(_section_minutes(song, s, reps) for s in counting)
    return SongState(parts=parts, runs=len(runs), runs_target=runs_target, progress=progress,
                     freshness=freshness, last_run=last_run, remaining_minutes=remaining)


def forecast(
    remaining_minutes: float,
    reps: Iterable[ledger.Rep],
    *,
    gig_date: date | None,
    now: datetime,
) -> Forecast:
    """`reps` is my ledger for this setlist's songs; its oldest line says how much history
    there is to average."""
    resolved = ledger.resolve(reps)
    today = now.date()
    pace = None
    if resolved:
        first = min(_time(r) for r in resolved)
        if now - first >= timedelta(days=MIN_HISTORY_DAYS):
            # the first rep's own instant, not "now minus its age": rounding must not drop it
            since = max(first, now - timedelta(days=PACE_DAYS))
            window = (now - since).total_seconds() / 86400.0
            minutes = sum(r.loop_s for r in resolved if _time(r) >= since) / 60.0
            pace = minutes / (window / 7.0)

    needed = None
    if gig_date is not None and gig_date >= today and remaining_minutes > 0:
        needed = remaining_minutes / (max(1, (gig_date - today).days) / 7.0)

    ready_on = None
    if pace and remaining_minutes > 0:
        days = remaining_minutes / pace * 7
        if days <= MAX_FORECAST_DAYS:
            ready_on = today + timedelta(days=round(days))

    if remaining_minutes <= 0:
        verdict = "ready"
    elif gig_date is not None and gig_date < today:
        verdict = "past"
    elif pace is None:
        verdict = "no_pace"
    elif needed is None:
        verdict = "no_gig"
    elif pace >= needed * AHEAD_FACTOR:
        verdict = "ahead"
    elif pace >= needed - 1e-9:
        verdict = "on_track"
    else:
        verdict = "behind"
    return Forecast(remaining_minutes=remaining_minutes, pace_minutes_per_week=pace,
                    needed_minutes_per_week=needed, ready_on=ready_on, verdict=verdict)


def _staleness(last: datetime | None, now: datetime) -> float:
    if last is None:
        return 1.0
    return max(0.0, min(1.0, (now - last).total_seconds() / (QUIET_DAYS * 86400)))


def next_up(
    items: Sequence[tuple[manifest.Song, SongState, Sequence[ledger.Rep]]],
    cfg,
    *,
    now: datetime,
) -> Suggestion | None:
    """The one thing to practise next, from `(song, state, my reps)` in setlist order.

    Never-played songs first, then the highest `gap * weight_gap + staleness * weight_cold`,
    ties going to the earlier song. Weak parts are drilled before the song is run through.
    A song that is complete and fresh is not suggested at all."""
    best: tuple[tuple[bool, float], Suggestion] | None = None
    for song, state, reps in items:
        if state.progress >= 1.0 and state.freshness == "fresh":
            continue
        counting = _counting(song)
        if state.parts is not None and state.parts < LEARN_BELOW:
            def weakness(s: manifest.Section, song=song, reps=reps) -> tuple:
                last = ledger.last_practised(reps, song.slug, s.id)
                return (practice.reached(reps, song, s, song.practice),
                        last.timestamp() if last else 0.0, s.start_s)

            section = min(counting, key=weakness)
            kind, sid, name = "learn", section.id, section.name
            target = section.target_speed
            reached = practice.reached(reps, song, section, song.practice)
            last = ledger.last_practised(reps, song.slug)
        else:
            whole = next((s for s in song.sections if s.full_song), None)
            kind = "run"
            sid, name = (whole.id, whole.name) if whole else (WHOLE_SONG_ID, "Whole song")
            target = whole.target_speed if whole else RUN_SPEED
            reached = state.runs / state.runs_target
            last = state.last_run
        score = ((1.0 - state.progress) * cfg.weight_gap
                 + _staleness(last, now) * cfg.weight_cold)
        rank = (state.freshness == "never_played", score)
        if best is None or rank > best[0]:
            best = (rank, Suggestion(
                slug=song.slug, kind=kind, section_id=sid, section_name=name,
                target_speed=target, reached=min(1.0, reached), freshness=state.freshness,
                last_run=state.last_run, score=score))
    return best[1] if best else None
