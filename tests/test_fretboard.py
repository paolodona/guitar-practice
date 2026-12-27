"""`woodshed.fretboard`: the replay behind the fretboard trainer."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from woodshed import fretboard as fb
from woodshed.errors import WoodshedError

GUITAR = fb.INSTRUMENTS["guitar"]
NOW = datetime(2026, 12, 26, 12, 0, tzinfo=UTC)


def ans(string, fret, seconds=1.0, *, ago_days=0.0, missed=False, round="r", at=None):
    return fb.Answer(string, fret, at or NOW - timedelta(days=ago_days), seconds, missed, round)


def learnt(stage, *, ago_days=0.0):
    """Every note up to *stage* answered instantly, often enough to be lit."""
    return [ans(p.string, p.fret, ago_days=ago_days) for p in GUITAR.positions if p.stage <= stage
            for _ in range(4)]


def cell(state, string, fret):
    return next(p for p in state["positions"] if (p["string"], p["fret"]) == (string, fret))


def test_the_neck_runs_to_15_on_the_low_e_and_19_on_the_high_e() -> None:
    assert len(GUITAR.positions) == 108
    assert max(p.fret for p in GUITAR.positions if p.string == 0) == 15
    assert max(p.fret for p in GUITAR.positions if p.string == 5) == 19
    assert fb.is_position(5, 19) and not fb.is_position(0, 16) and not fb.is_position(6, 0)
    assert not fb.is_position(0, -1)


def test_names_are_standard_whatever_the_tuning() -> None:
    a = cell(fb.state([], NOW), 3, 2)  # the owner's own example: A on the G string
    assert (a["sharp"], a["midi"]) == ("A", 57)
    assert (cell(fb.state([], NOW), 1, 1)["sharp"], cell(fb.state([], NOW), 1, 1)["flat"]) \
        == ("A♯", "B♭")


def test_a_tuning_moves_only_the_sound() -> None:
    assert fb.offsets("E standard") == [0] * 6
    assert fb.offsets("D standard") == [-2] * 6
    assert fb.offsets("Drop D") == [-2, 0, 0, 0, 0, 0]
    assert fb.offsets("Drop C") == [-4, -2, -2, -2, -2, -2]
    with pytest.raises(WoodshedError):
        fb.offsets("Banjo")


def test_every_stage_contains_the_one_before_and_the_last_is_the_whole_neck() -> None:
    totals = [s["total"] for s in fb.state([], NOW)["stages"]]
    assert totals == sorted(set(totals)) and totals[0] == 8 and totals[-1] == 108


def test_nothing_played_is_nothing_lit() -> None:
    s = fb.state([], NOW)
    assert (s["lit"], s["stage"], s["rounds"]) == (0, 0, [])
    assert cell(s, 0, 0)["usual_s"] is None and cell(s, 0, 0)["level"] == 0


def test_one_quick_answer_does_not_light_a_note_two_do() -> None:
    assert not cell(fb.state([ans(0, 0)], NOW), 0, 0)["lit"]
    assert cell(fb.state([ans(0, 0), ans(0, 0)], NOW), 0, 0)["lit"]


def test_a_miss_always_makes_the_usual_time_worse() -> None:
    quick = [ans(0, 0)] * 6
    before = cell(fb.state(quick, NOW), 0, 0)
    after = cell(fb.state([*quick, ans(0, 0, 0.5, missed=True)], NOW), 0, 0)
    assert after["usual_s"] > before["usual_s"]
    assert (after["misses"], after["answers"]) == (1, 7)


def test_a_phone_put_down_mid_note_does_not_wreck_it() -> None:
    long = cell(fb.state([ans(0, 0, 900.0)], NOW), 0, 0)["usual_s"]
    assert long == cell(fb.state([ans(0, 0, fb.MAX_S)], NOW), 0, 0)["usual_s"]


def test_a_lit_note_fades_after_three_weeks_and_a_quick_answer_brings_it_back() -> None:
    old = [ans(0, 0, ago_days=22)] * 4
    faded = cell(fb.state(old, NOW), 0, 0)
    assert faded["faded"] and not faded["lit"] and faded["level"] == 4
    again = cell(fb.state([*old, ans(0, 0)], NOW), 0, 0)
    assert again["lit"] and not again["faded"]
    assert not cell(fb.state([ans(0, 0, ago_days=20)] * 4, NOW), 0, 0)["faded"]


def test_a_note_that_was_never_quick_is_slow_not_faded() -> None:
    assert not cell(fb.state([ans(0, 0, 6.0, ago_days=90)], NOW), 0, 0)["faded"]


def test_the_next_stage_opens_at_nine_in_ten() -> None:
    first = [p for p in GUITAR.positions if p.stage == 0]
    seven = [ans(p.string, p.fret) for p in first[:7] for _ in range(4)]
    assert fb.state(seven, NOW)["stage"] == 0  # 7 of 8 is under 90 %
    assert fb.state(learnt(0), NOW)["stage"] == 1
    assert fb.state(learnt(5), NOW)["stage"] == 5


def test_fading_never_closes_a_stage() -> None:
    s = fb.state(learnt(2, ago_days=60), NOW)
    assert (s["stage"], s["lit"]) == (3, 0)


def test_replay_is_by_time_not_by_arrival() -> None:
    """An answer retried after a lost connection arrives late with its own time."""
    a = ans(0, 0, 1.0, at=NOW - timedelta(minutes=2))
    b = ans(0, 0, 8.0, at=NOW - timedelta(minutes=1))
    assert fb.state([a, b], NOW) == fb.state([b, a], NOW)


def test_rounds_are_notes_a_minute_and_short_ones_are_left_out() -> None:
    full = [ans(0, 0, 3.0, missed=i == 0, round="full", at=NOW + timedelta(seconds=i))
            for i in range(20)]
    s = fb.rounds([*full, ans(0, 1, 1.0, round="given-up")])
    assert s == [{"notes": 20, "first_try": 19, "per_minute": 20}]


def test_a_long_history_replays_quickly() -> None:
    """Replayed on every request: 20,000 answers is years of daily rounds."""
    import time
    many = [ans(p.string, p.fret, 1 + (i % 5), at=NOW - timedelta(minutes=i))
            for i, p in zip(range(20000), GUITAR.positions * 200, strict=False)]
    start = time.perf_counter()
    fb.state(many, NOW)
    assert time.perf_counter() - start < 2.0


@pytest.mark.parametrize(("key", "opens", "total"), [
    ("bass4", "E A D G", 71), ("bass5", "B E A D G", 87), ("bass6", "B E A D G C", 107)])
def test_a_bass_is_its_own_neck_in_fourths(key, opens, total) -> None:
    s = fb.state([], NOW, key)
    assert " ".join(x["short"] for x in s["strings"]) == opens
    pitches = [x["open"] for x in s["strings"]]
    assert all(b - a == 5 for a, b in zip(pitches, pitches[1:], strict=False))
    assert pitches[opens.split().index("E")] == 28  # an octave below a guitar's low E
    assert (s["total"], s["instrument"]) == (total, key)
    totals = [x["total"] for x in s["stages"]]
    assert totals == sorted(set(totals)) and totals[0] == 8 and totals[-1] == total


def test_drop_d_drops_the_e_string_on_every_instrument() -> None:
    assert fb.offsets("Drop D", "bass4") == [-2, 0, 0, 0]
    assert fb.offsets("Drop D", "bass5") == [0, -2, 0, 0, 0]
    assert fb.offsets("D standard", "bass6") == [-2] * 6


def test_every_stage_of_a_bass_can_be_opened() -> None:
    everything = [ans(p.string, p.fret) for p in fb.INSTRUMENTS["bass5"].positions
                  for _ in range(4)]
    s = fb.state(everything, NOW, "bass5")
    assert (s["stage"], s["lit"]) == (5, 87)
