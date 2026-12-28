"""Learning the notes on a fretboard: which I know, how fast, and what to learn next.

One call is a note and a string ("A, G string"); one answer is how long I took to find it and
whether I got it wrong first. Everything on the screen -- the lit neck, the stage, my usual time
for a note, the rounds -- is replayed from those answers on each request. Nothing is ever stored.

**Names follow the shape, sound follows the tuning.** Fret 2 of the G string is "A" however the
instrument is tuned: that is the name a player thinks in. A tuning only moves the pitch the app
plays and listens for (`offsets`), string by string, so a drop tuning is exact here even though
`tuning.pitch_of` rightly refuses to turn one into a single transpose number.

**Each instrument is learnt separately.** The rules are one set, the necks are `INSTRUMENTS`, and
an answer belongs to the instrument it was given on.

**Lit fades** (Paolo, 2026-12-26). A note is lit when my usual time for it is under `QUICK_S`, and
stops being lit when I have not played it for `FADE_DAYS`; one more quick answer lights it again.
A stage, once open, never closes: fading says what has gone quiet, not what was never learnt.

**A stage is learnt in steps** (Paolo, 2026-12-28): a string, then a pair of strings, and past fret
5 a band of frets across the neck, so calls stay close together while they are new. A step, like a
stage, never closes: practice here is irregular and a break must cost a warm-up, not progress.

**Spacing.** Each separate day a note is answered quickly and right first time pushes its next
review further out (`REVIEW_DAYS`); a miss or a slow answer brings it back to tomorrow. A long gap
followed by a quick answer counts in full: it is the strongest evidence there is.

Stdlib only, like the other pure modules.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from math import ceil

from woodshed import tuning

#: Usual time, in seconds, under which a note is lit (Paolo, 2026-12-26) ...
QUICK_S = 2.5
#: ... under which it is instant ...
INSTANT_S = 1.5
#: ... and over which it is still being worked out.
SLOW_S = 4.0
#: What a note I have never played is assumed to take: the pace a first round races.
START_S = 4.0
#: One answer never counts for more than this: the phone was put down, not the note forgotten.
MAX_S = 10.0
#: How much of the usual time each new answer replaces.
WEIGHT = 0.4
#: A wrong first try costs this on top of the time it took.
MISS_S = 1.0
FADE_DAYS = 21
#: Days until a note is due again, by the number of separate days it has been quick.
REVIEW_DAYS = (1, 3, 7, 14, 30)
#: Quick on this many separate days, with no miss or slow answer since: solid.
SOLID_DAYS = 3
#: The fret bands of the stages past fret 5.
BANDS = ((6, 7), (8, 9), (10, 12))
HIGH_BANDS = ((13, 15), (16, 99))
MIXED = "Everything mixed"
#: The share of a stage (or a step) that has to be lit to open the next one.
STAGE_SHARE = 0.9
#: Fewer answers than this is a round given up on, not a speed worth comparing.
MIN_ROUND = 8
ROUNDS_SHOWN = 10

SHARPS = ("C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B")
FLATS = ("C", "D♭", "D", "E♭", "E", "F", "G♭", "G", "A♭", "A", "B♭", "B")
DROP = "Drop "


@dataclass(frozen=True)
class Answer:
    string: int
    fret: int
    t: datetime
    seconds: float
    missed: bool = False
    round: str = ""


@dataclass(frozen=True)
class Position:
    string: int
    fret: int
    midi: int
    stage: int  # the first stage that asks for it


@dataclass
class Known:
    """What my answers say about one position."""

    answers: int = 0
    misses: int = 0
    usual_s: float = START_S
    last: datetime | None = None
    days: int = 0  # separate days answered quickly since the last miss or slow answer
    day: date | None = None  # the latest of them

    def due(self, now: datetime) -> bool:
        if self.last is None:
            return False
        wait = REVIEW_DAYS[min(max(self.days, 1), len(REVIEW_DAYS)) - 1]
        return (now.date() - self.last.date()).days >= wait

    def faded(self, now: datetime) -> bool:
        return self.last is not None and now - self.last > timedelta(days=FADE_DAYS)

    def lit(self, now: datetime) -> bool:
        return self.answers > 0 and self.usual_s < QUICK_S and not self.faded(now)


STAGES: tuple[str, ...] = (
    "Naturals to fret 5, low strings",
    "Naturals to fret 5, all strings",
    "Sharps and flats to fret 5",
    "Naturals to fret 12",
    "Every note to fret 12",
    "The whole neck",
)


def _stage(string: int, midi: int, fret: int) -> int:
    natural = len(SHARPS[midi % 12]) == 1
    if fret <= 5:
        if not natural:
            return 2
        return 0 if string < 2 else 1
    if fret <= 12:
        return 3 if natural else 4
    return 5


def _steps(strings: tuple, positions: tuple) -> tuple:
    """Each stage's steps, in order: (name, places). Every place is in exactly one."""
    out = []
    for stage in range(len(STAGES)):
        mine = [p for p in positions if p.stage == stage]
        on = sorted({p.string for p in mine})
        if stage < 2:  # a string at a time
            groups = [(strings[s].name, [p for p in mine if p.string == s]) for s in on]
        elif stage == 2:  # sharps and flats, two strings at a time
            groups = []
            for i in range(0, len(on), 2):
                pair = on[i:i + 2]
                named = " and ".join(strings[s].short for s in pair)
                groups.append((f"{named} string{'s' if len(pair) > 1 else ''}",
                               [p for p in mine if p.string in pair]))
        else:  # a band of frets across the neck
            groups = [(f"Frets {lo}\u2013{hi}" if hi < 99 else f"Frets {lo} and up",
                       [p for p in mine if lo <= p.fret <= hi])
                      for lo, hi in (HIGH_BANDS if stage == 5 else BANDS)]
        out.append(tuple((name, tuple((p.string, p.fret) for p in group))
                         for name, group in groups if group))
    return tuple(out)


@dataclass(frozen=True)
class String:
    name: str  # as called: "Low E string"
    short: str  # as written beside the neck
    open: int  # MIDI
    last_fret: int  # the last one asked


class Instrument:
    """A neck: its strings, lowest first, and every place on it the trainer asks for."""

    def __init__(self, name: str, *strings: String) -> None:
        self.name = name
        self.strings = strings
        self.positions = tuple(
            Position(s, f, x.open + f, _stage(s, x.open + f, f))
            for s, x in enumerate(strings) for f in range(x.last_fret + 1))
        self.by_place = {(p.string, p.fret): p for p in self.positions}
        self.steps = _steps(strings, self.positions)


def _bass(name: str, opens: str) -> Instrument:
    pitch = {"B": (23, 15), "E": (28, 15), "A": (33, 16), "D": (38, 17), "G": (43, 19),
             "C": (48, 19)}
    return Instrument(name, *(String(f"{o} string", o, *pitch[o]) for o in opens))


GUITAR = "guitar"
INSTRUMENTS: dict[str, Instrument] = {
    GUITAR: Instrument(
        "Guitar",
        String("Low E string", "E", 40, 15),
        String("A string", "A", 45, 16),
        String("D string", "D", 50, 17),
        String("G string", "G", 55, 17),
        String("B string", "B", 59, 18),
        String("High E string", "e", 64, 19),
    ),
    "bass4": _bass("Bass, 4 strings", "EADG"),
    "bass5": _bass("Bass, 5 strings", "BEADG"),
    "bass6": _bass("Bass, 6 strings", "BEADGC"),
}


def is_position(string: int, fret: int, instrument: str = GUITAR) -> bool:
    return (string, fret) in INSTRUMENTS[instrument].by_place


def offsets(name: str, instrument: str = GUITAR) -> list[int]:
    """Semitones each string sounds from standard, lowest string first. A drop tuning is its
    parent standard tuning with the low E string a further tone down: that is the string "Drop D"
    names, also on a bass with a low B below it."""
    strings = INSTRUMENTS[instrument].strings
    moved = [tuning.pitch_of(name)] * len(strings)
    if name.startswith(DROP):
        moved[next(i for i, x in enumerate(strings) if x.short == "E")] -= 2
    return moved


def replay(answers: Iterable[Answer],
           instrument: str = GUITAR) -> tuple[dict[tuple[int, int], Known], int, int]:
    """What I know of every position I have answered, the furthest stage I have opened, and the
    step of it I am on (as many as it has steps: everything mixed)."""
    neck = INSTRUMENTS[instrument]
    known: dict[tuple[int, int], Known] = {}
    stage = step = 0
    for a in sorted(answers, key=lambda a: a.t):
        place = (a.string, a.fret)
        if place not in neck.by_place:
            continue  # a range that was narrowed later: the row stays, it just asks nothing
        k = known.setdefault(place, Known())
        was_lit = k.lit(a.t)
        took = min(max(a.seconds, 0.0), MAX_S)
        if a.missed:
            took = max(took, k.usual_s) + MISS_S
            k.misses += 1
        k.usual_s += WEIGHT * (took - k.usual_s)
        k.answers += 1
        k.last = a.t
        if a.missed or a.seconds > QUICK_S:
            k.days, k.day = 0, None
        elif k.day != a.t.date():
            k.days, k.day = k.days + 1, a.t.date()
        # Only a note newly lit can complete anything, so only then is it counted.
        while not was_lit and k.lit(a.t):
            if step < len(neck.steps[stage]):
                group = neck.steps[stage][step][1]
                if _lit(known, group, a.t) >= STAGE_SHARE * len(group):
                    step += 1
                    continue
            elif stage < len(STAGES) - 1:  # every step done: now the mix of it all
                lit, total = _count(neck, known, stage, a.t)
                if lit >= STAGE_SHARE * total:
                    stage, step = stage + 1, 0
                    continue
            break
    return known, stage, step


def _lit(known: dict[tuple[int, int], Known], places: Iterable[tuple[int, int]],
         now: datetime) -> int:
    return sum(1 for place in places if (k := known.get(place)) and k.lit(now))


def _count(neck: Instrument, known: dict[tuple[int, int], Known], stage: int,
           now: datetime) -> tuple[int, int]:
    asked = [(p.string, p.fret) for p in neck.positions if p.stage <= stage]
    return _lit(known, asked, now), len(asked)


def _step(neck: Instrument, known: dict[tuple[int, int], Known], stage: int, step: int,
          now: datetime) -> dict:
    """Where I am inside the stage, and what it takes to get further."""
    steps = neck.steps[stage]
    if step < len(steps):
        name, group = steps[step]
        lit, total = _lit(known, group, now), len(group)
        after = steps[step + 1][0] if step + 1 < len(steps) else MIXED.lower()
    else:
        name, (lit, total) = MIXED, _count(neck, known, stage, now)
        after = f"stage {stage + 2}" if stage < len(STAGES) - 1 else None
    more = max(0, ceil(STAGE_SHARE * total) - lit) if after else 0
    return {"index": step, "count": len(steps), "name": name, "more": more, "next": after}


def _level(k: Known | None) -> int:
    """0 not played, 1 over 4 s, 2 under 4, 3 lit, 4 instant."""
    if k is None:
        return 0
    return 1 + sum(k.usual_s < limit for limit in (SLOW_S, QUICK_S, INSTANT_S))


def rounds(answers: Iterable[Answer]) -> list[dict]:
    """My last rounds, oldest first: notes a minute, and how many were right first time."""
    grouped: dict[str, list[Answer]] = {}
    for a in sorted(answers, key=lambda a: a.t):
        grouped.setdefault(a.round, []).append(a)
    out = []
    for group in grouped.values():
        if len(group) < MIN_ROUND:
            continue
        spent = sum(a.seconds for a in group)
        out.append({
            "notes": len(group),
            "first_try": sum(not a.missed for a in group),
            "per_minute": round(60 * len(group) / spent) if spent > 0 else 0,
        })
    return out[-ROUNDS_SHOWN:]


def state(answers: Iterable[Answer], now: datetime, instrument: str = GUITAR) -> dict:
    """Everything the screen draws, from the answers given on *instrument*."""
    neck = INSTRUMENTS[instrument]
    answers = list(answers)
    known, stage, step = replay(answers, instrument)
    steps = neck.steps[stage]
    current = set(steps[step][1]) if step < len(steps) else set()
    # the step just before: the previous one here, or the last of the stage before
    partner = set(steps[step - 1][1] if step else neck.steps[stage - 1][-1][1] if stage else ())
    opened = {place for _, group in steps[:step + 1] for place in group}
    positions = []
    for p in neck.positions:
        k = known.get((p.string, p.fret))
        place = (p.string, p.fret)
        stale = k is not None and k.usual_s >= QUICK_S and k.faded(now)
        positions.append({
            "open": p.stage < stage or (p.stage == stage and place in opened),
            "now": place in current,
            "partner": place in partner,
            "show": k is None or stale,  # show where it is before asking
            "due": k is not None and k.due(now),
            "solid": k is not None and k.days >= SOLID_DAYS,
            "string": p.string, "fret": p.fret, "midi": p.midi, "stage": p.stage,
            "sharp": SHARPS[p.midi % 12], "flat": FLATS[p.midi % 12],
            "level": _level(k),
            "lit": k is not None and k.lit(now),
            "faded": k is not None and k.usual_s < QUICK_S and k.faded(now),
            "usual_s": round(k.usual_s, 2) if k else None,
            "answers": k.answers if k else 0,
            "misses": k.misses if k else 0,
            "last": k.last.isoformat() if k and k.last else None,
        })
    counts = [_count(neck, known, i, now) for i in range(len(STAGES))]
    return {
        "instrument": instrument,
        "instruments": {key: x.name for key, x in INSTRUMENTS.items()},
        "strings": [{"name": x.name, "short": x.short, "open": x.open, "last_fret": x.last_fret}
                    for x in neck.strings],
        "positions": positions,
        "stage": stage,
        "step": _step(neck, known, stage, step, now),
        "stages": [{"name": name, "lit": lit, "total": total}
                   for name, (lit, total) in zip(STAGES, counts, strict=True)],
        "lit": counts[-1][0],
        "total": counts[-1][1],
        "rounds": rounds(answers),
        "limits": {"instant_s": INSTANT_S, "quick_s": QUICK_S, "slow_s": SLOW_S,
                   "start_s": START_S, "fade_days": FADE_DAYS, "solid_days": SOLID_DAYS},
        "tunings": {name: offsets(name, instrument) for name in tuning.KNOWN_TUNINGS},
    }
