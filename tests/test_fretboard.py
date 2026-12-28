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


# ---- steps inside a stage (Paolo, 2026-12-28) -------------------------------------------


def places(state, key="now"):
    return {(p["string"], p["fret"]) for p in state["positions"] if p[key]}


def quick(where, **kw):
    return [ans(s, f, **kw) for s, f in where for _ in range(4)]


LOW_E = {(0, 0), (0, 1), (0, 3), (0, 5)}
A_STRING = {(1, 0), (1, 2), (1, 3), (1, 5)}


def test_a_stage_is_learnt_a_step_at_a_time() -> None:
    s = fb.state([], NOW)
    assert places(s) == places(s, "open") == LOW_E
    step = s["step"]
    assert (step["name"], step["more"], step["next"]) == ("Low E string", 4, "A string")
    s = fb.state(quick(LOW_E), NOW)
    assert (s["stage"], places(s), places(s, "partner")) == (0, A_STRING, LOW_E)
    assert places(s, "open") == LOW_E | A_STRING
    s = fb.state(learnt(0), NOW)
    assert (s["stage"], s["step"]["name"], places(s, "partner")) == (1, "D string", A_STRING)


def test_past_fret_five_the_neck_opens_a_band_of_frets_at_a_time() -> None:
    s = fb.state(learnt(2), NOW)
    assert (s["stage"], s["step"]["name"]) == (3, "Frets 6\u20137")
    assert {f for _, f in places(s)} == {7, 6} and len(places(s)) == 6
    names = [name for name, _ in fb.INSTRUMENTS["guitar"].steps[3]]
    assert names == ["Frets 6\u20137", "Frets 8\u20139", "Frets 10\u201312"]
    top = [n for n, _ in fb.INSTRUMENTS["guitar"].steps[5]]
    assert top == ["Frets 13\u201315", "Frets 16 and up"]


def test_every_place_is_in_exactly_one_step_on_every_instrument() -> None:
    for neck in fb.INSTRUMENTS.values():
        every = [p for steps in neck.steps for _, group in steps for p in group]
        assert sorted(every) == sorted((p.string, p.fret) for p in neck.positions)


def test_after_the_last_step_everything_is_mixed() -> None:
    strings = [p for p in GUITAR.positions if p.stage == 1]
    lit = quick([(p.string, p.fret) for p in strings if p.string < 5])
    s = fb.state([*learnt(0), *lit], NOW)
    assert (s["stage"], s["step"]["name"]) == (1, "High E string")
    assert fb.state(learnt(5), NOW)["step"]["name"] == "Everything mixed"


def test_a_break_closes_nothing() -> None:
    old = fb.state(learnt(0, ago_days=60), NOW)
    assert (old["stage"], old["step"]["name"]) == (1, "D string")
    assert places(old, "open") >= LOW_E | A_STRING
    assert cell(old, 0, 0)["faded"] and not cell(old, 0, 0)["show"]  # known: asked, not re-taught


def test_a_note_still_being_learnt_is_shown_again_after_a_break() -> None:
    assert cell(fb.state([], NOW), 0, 1)["show"]
    assert not cell(fb.state([ans(0, 1, 6.0, ago_days=2)], NOW), 0, 1)["show"]
    assert cell(fb.state([ans(0, 1, 6.0, ago_days=30)], NOW), 0, 1)["show"]


def days(*ago, **kw):
    return [ans(0, 0, ago_days=d, **kw) for d in ago]


def test_a_note_comes_due_later_each_day_it_is_answered_quickly() -> None:
    def due(answers):
        return cell(fb.state(answers, NOW), 0, 0)["due"]

    assert not due(days(0)) and due(days(1))
    assert not due(days(3, 1)) and due(days(5, 3))  # two days: every 3
    assert not due(days(14, 9, 6)) and due(days(16, 10, 7))  # three days: every 7
    assert due([*days(16, 10, 2), *days(1, seconds=5.0)])  # slow: back to every day
    assert due([*days(16, 10, 2), *days(1, missed=True)])
    assert not due([])


def test_solid_is_quick_on_three_different_days_and_a_miss_undoes_it() -> None:
    def solid(answers):
        return cell(fb.state(answers, NOW), 0, 0)["solid"]

    assert not solid(days(0, 0, 0, 0, 0, 0))
    assert solid(days(9, 5, 1))
    assert solid(days(90, 60, 1))  # a long gap, then right: not held against me
    assert not solid([*days(9, 5, 1), *days(0, missed=True)])


def test_a_stage_never_opens_over_a_step_i_have_not_reached() -> None:
    """33 of 36 is over 90 %, with a whole pair of strings' sharps barely started."""
    sharps = [p for _, group in GUITAR.steps[2][:2] for p in group]
    nearly = [*learnt(1), *quick([*sharps, GUITAR.steps[2][2][1][0]])]
    s = fb.state(nearly, NOW)
    assert (s["stage"], s["step"]["name"]) == (2, "B and e strings")
