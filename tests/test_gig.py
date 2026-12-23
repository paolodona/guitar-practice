"""`woodshed.gig`: how far a setlist is from gig-ready (Paolo, 2026-12-23).

A song is two halves, its marked sections ("parts") and N completed full plays ("runs");
freshness is kept apart from progress; the forecast is in minutes, from my recent pace."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import pytest

from woodshed import gig, ledger, manifest

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
_ids = iter(range(100_000))


class Cfg:
    weight_gap = 1.0
    weight_cold = 1.0


def _section(sid: str, start: float = 10, end: float = 40, **kw) -> manifest.Section:
    return manifest.Section(id=sid, name=sid.title(), start_s=start, end_s=end, snapped="free",
                            target_speed=100.0, **kw)


def _song(slug: str = "snow", *sections: manifest.Section) -> manifest.Song:
    whole = _section("whole-song", 0, 240, full_song=True)
    return manifest.Song(slug=slug, title=slug.title(), artist="", recording=manifest.Recording(
        file="audio/x.flac", sha256="ab" * 32, duration_s=240.0, tuning="E standard"),
        sections=[*sections, whole])


def _rep(section: str = "whole-song", speed: float = 100.0, *, days_ago: float = 1,
         slug: str = "snow", passed: bool = True, clean: bool = True, loop_s: float = 240.0,
         **kw) -> ledger.Rep:
    t = (NOW - timedelta(days=days_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return ledger.Rep(t=t, song=slug, section=section, speed=speed, semitones=0, passed=passed,
                      clean=clean, loop_s=loop_s, setlist=None, source="ui",
                      id=f"r{next(_ids)}", **kw)


def _state(song, reps, **kw):
    kw.setdefault("duration_s", 240.0)
    return gig.song_state(song, reps, now=NOW, **kw)


# runs and progress ---------------------------------------------------------


def test_the_default_is_twenty_runs() -> None:
    assert gig.RUNS_TARGET == 20
    assert _state(_song(), []).runs_target == 20


def test_a_song_with_no_sections_is_all_runs() -> None:
    state = _state(_song(), [_rep() for _ in range(10)])
    assert state.parts is None
    assert state.runs == 10 and state.progress == pytest.approx(0.5)


def test_parts_and_runs_are_half_each() -> None:
    song = _song("snow", _section("solo"))
    reps = [_rep("solo", loop_s=30) for _ in range(3)] + [_rep() for _ in range(5)]
    state = _state(song, reps)
    assert state.parts == 1.0 and state.runs == 5
    assert state.progress == pytest.approx(0.5 * 1.0 + 0.5 * 0.25)


def test_runs_past_the_target_do_not_count_extra() -> None:
    state = _state(_song(), [_rep() for _ in range(50)])
    assert state.runs == 50 and state.progress == 1.0


def test_a_run_is_a_completed_full_play_at_speed_mistakes_or_not() -> None:
    reps = [_rep(clean=False), _rep(speed=110), _rep(speed=95), _rep(passed=False),
            _rep("solo")]
    assert _state(_song("snow", _section("solo")), reps).runs == 2


def test_the_setlist_tempo_sets_the_speed_a_run_needs() -> None:
    assert _state(_song(), [_rep(speed=95)], run_speed=95.0).runs == 1


def test_a_retracted_run_does_not_count() -> None:
    first = _rep()
    undo = _rep(passed=False, retracted=True, retracts=first.id)
    assert _state(_song(), [first, undo]).runs == 0


# freshness -----------------------------------------------------------------


@pytest.mark.parametrize(("reps", "expected"), [
    ([], "never_played"),
    ([_rep("solo")], "never_run"),
    ([_rep(speed=80)], "never_run"),
    ([_rep(days_ago=22)], "quiet"),
    ([_rep(days_ago=20)], "fresh"),
    # drilled yesterday, but the last time it was played whole was a month ago
    ([_rep(days_ago=30), _rep("solo", days_ago=1)], "quiet"),
])
def test_freshness(reps, expected) -> None:
    assert _state(_song("snow", _section("solo")), reps).freshness == expected


# what is left --------------------------------------------------------------


def test_remaining_minutes_of_runs() -> None:
    state = _state(_song(), [_rep() for _ in range(5)])
    assert state.remaining_minutes == pytest.approx(15 * 4.0)


def test_remaining_minutes_of_a_section_counts_the_rungs_left() -> None:
    """Start 60, step 5, 3 clean reps a rung: nothing banked means 60..100 is nine rungs of a
    30 s section; with 90 sustained only 95 and 100 are left."""
    song = _song("snow", _section("solo"))
    runs = [_rep() for _ in range(20)]
    untouched = _state(song, runs)
    assert untouched.remaining_minutes == pytest.approx(
        sum(3 * 30 / (s / 100) for s in range(60, 101, 5)) / 60)
    at90 = _state(song, runs + [_rep("solo", 90) for _ in range(3)])
    assert at90.remaining_minutes == pytest.approx(3 * 30 * (1 / 0.95 + 1) / 60)


def test_a_finished_song_has_nothing_left() -> None:
    song = _song("snow", _section("solo"))
    reps = [_rep() for _ in range(20)] + [_rep("solo") for _ in range(3)]
    state = _state(song, reps)
    assert state.progress == 1.0 and state.remaining_minutes == 0.0


# forecast ------------------------------------------------------------------


def _history(*pairs):
    return [_rep(days_ago=d, loop_s=m * 60) for d, m in pairs]


def test_pace_is_the_last_four_weeks_per_week() -> None:
    f = gig.forecast(600, _history((40, 999), (27, 100), (3, 140)),
                     gig_date=date(2027, 2, 17), now=NOW)
    assert f.pace_minutes_per_week == pytest.approx(60)
    assert f.needed_minutes_per_week == pytest.approx(600 / 8)
    assert f.verdict == "behind" and f.ready_on == date(2027, 3, 3)


def test_a_shorter_history_is_averaged_over_its_own_length() -> None:
    f = gig.forecast(100, _history((14, 60), (1, 60)), gig_date=None, now=NOW)
    assert f.pace_minutes_per_week == pytest.approx(60)
    assert f.verdict == "no_gig" and f.needed_minutes_per_week is None


def test_under_two_weeks_of_history_there_is_no_pace_only_what_is_needed() -> None:
    f = gig.forecast(600, _history((5, 100)), gig_date=date(2027, 2, 17), now=NOW)
    assert f.pace_minutes_per_week is None and f.ready_on is None
    assert f.needed_minutes_per_week == pytest.approx(75) and f.verdict == "no_pace"


@pytest.mark.parametrize(("per_week", "verdict"), [(75, "on_track"), (100, "ahead"),
                                                   (74, "behind")])
def test_verdicts(per_week, verdict) -> None:
    reps = _history((28, per_week * 2), (1, per_week * 2))
    f = gig.forecast(600, reps, gig_date=date(2027, 2, 17), now=NOW)
    assert f.verdict == verdict


def test_nothing_lately_has_no_ready_date() -> None:
    f = gig.forecast(600, _history((60, 100)), gig_date=date(2027, 2, 17), now=NOW)
    assert f.pace_minutes_per_week == 0 and f.ready_on is None and f.verdict == "behind"


def test_ready_and_past() -> None:
    assert gig.forecast(0, [], gig_date=None, now=NOW).verdict == "ready"
    assert gig.forecast(60, [], gig_date=date(2026, 12, 1), now=NOW).verdict == "past"


# next up -------------------------------------------------------------------


def _next(*songs_and_reps):
    items = [(song, _state(song, reps), reps) for song, reps in songs_and_reps]
    return gig.next_up(items, Cfg(), now=NOW)


def test_a_never_played_song_comes_first() -> None:
    got = _next((_song("drilled"), [_rep(slug="drilled", days_ago=30)]), (_song("new"), []))
    assert (got.slug, got.kind, got.section_id) == ("new", "run", "whole-song")


def test_weak_parts_are_drilled_before_a_full_run() -> None:
    song = _song("snow", _section("solo", 10, 40), _section("riff", 50, 60))
    reps = [_rep("riff", 70) for _ in range(3)]
    got = _next((song, reps))
    assert (got.kind, got.section_id, got.section_name) == ("learn", "solo", "Solo")
    assert got.reached == 0.0 and got.target_speed == 100.0


def test_parts_mostly_there_means_run_it() -> None:
    song = _song("snow", _section("solo"))
    got = _next((song, [_rep("solo", 85) for _ in range(3)]))
    assert (got.kind, got.section_id) == ("run", "whole-song")


def test_a_quiet_song_beats_one_run_today() -> None:
    got = _next((_song("today"), [_rep(slug="today", days_ago=0)]),
                (_song("quiet"), [_rep(slug="quiet", days_ago=40)]))
    assert got.slug == "quiet" and got.freshness == "quiet"


def test_nothing_left_to_suggest() -> None:
    assert _next((_song(), [_rep() for _ in range(20)])) is None


def test_a_finished_song_gone_quiet_is_suggested_again() -> None:
    got = _next((_song(), [_rep(days_ago=30) for _ in range(20)]))
    assert got is not None and got.kind == "run"


def test_the_oldest_rep_counts_towards_a_short_history() -> None:
    f = gig.forecast(100, _history((20.5, 60)), gig_date=None, now=NOW)
    assert f.pace_minutes_per_week == pytest.approx(60 / (20.5 / 7))


def test_a_glacial_pace_has_no_ready_date_rather_than_crashing() -> None:
    f = gig.forecast(1e7, _history((20, 0.01)), gig_date=None, now=NOW)
    assert f.ready_on is None
