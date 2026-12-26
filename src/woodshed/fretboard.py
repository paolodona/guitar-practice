"""Learning the notes on a fretboard: which I know, how fast, and what to learn next.

One call is a note and a string ("A, G string"); one answer is how long I took to find it and
whether I got it wrong first. Everything on the screen -- the lit neck, the stage, my usual time
for a note, the rounds -- is replayed from those answers on each request. Nothing is ever stored.

**Names follow the shape, sound follows the tuning.** Fret 2 of the G string is "A" however the
instrument is tuned: that is the name a player thinks in. A tuning only moves the pitch the app
plays and listens for (`offsets`), string by string, so a drop tuning is exact here even though
`tuning.pitch_of` rightly refuses to turn one into a single transpose number.

**Lit fades** (Paolo, 2026-12-26). A note is lit when my usual time for it is under `QUICK_S`, and
stops being lit when I have not played it for `FADE_DAYS`; one more quick answer lights it again.
A stage, once open, never closes: fading says what has gone quiet, not what was never learnt.

Stdlib only, like the other pure modules.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta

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
#: The share of a stage that has to be lit to open the next one.
STAGE_SHARE = 0.9
#: Fewer answers than this is a round given up on, not a speed worth comparing.
MIN_ROUND = 8
ROUNDS_SHOWN = 10

#: Lowest string first: name, open pitch (MIDI), last fret asked.
STRINGS: tuple[tuple[str, int, int], ...] = (
    ("Low E string", 40, 15),
    ("A string", 45, 16),
    ("D string", 50, 17),
    ("G string", 55, 17),
    ("B string", 59, 18),
    ("High E string", 64, 19),
)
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
    stage: int  # the first stage that asks for it

    @property
    def midi(self) -> int:
        return STRINGS[self.string][1] + self.fret


@dataclass
class Known:
    """What my answers say about one position."""

    answers: int = 0
    misses: int = 0
    usual_s: float = START_S
    last: datetime | None = None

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


def _stage(string: int, fret: int) -> int:
    natural = len(SHARPS[(STRINGS[string][1] + fret) % 12]) == 1
    if fret <= 5:
        if not natural:
            return 2
        return 0 if string < 2 else 1
    if fret <= 12:
        return 3 if natural else 4
    return 5


POSITIONS: tuple[Position, ...] = tuple(
    Position(s, f, _stage(s, f)) for s, (_, _, last) in enumerate(STRINGS) for f in range(last + 1)
)
_BY_PLACE = {(p.string, p.fret): p for p in POSITIONS}


def is_position(string: int, fret: int) -> bool:
    return (string, fret) in _BY_PLACE


def offsets(name: str) -> list[int]:
    """Semitones each string sounds from standard, lowest string first. A drop tuning is its
    parent standard tuning with the lowest string a further tone down."""
    moved = [tuning.pitch_of(name)] * len(STRINGS)
    if name.startswith(DROP):
        moved[0] -= 2
    return moved


def replay(answers: Iterable[Answer]) -> tuple[dict[tuple[int, int], Known], int]:
    """My usual time for every position I have answered, and the furthest stage I have opened."""
    known: dict[tuple[int, int], Known] = {}
    stage = 0
    for a in sorted(answers, key=lambda a: a.t):
        place = (a.string, a.fret)
        if place not in _BY_PLACE:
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
        # Only a note newly lit can complete a stage, so only then is the stage counted.
        while not was_lit and k.lit(a.t) and stage < len(STAGES) - 1:
            lit, total = _count(known, stage, a.t)
            if lit < STAGE_SHARE * total:
                break
            stage += 1
    return known, stage


def _count(known: dict[tuple[int, int], Known], stage: int, now: datetime) -> tuple[int, int]:
    asked = [p for p in POSITIONS if p.stage <= stage]
    lit = sum(1 for p in asked if (k := known.get((p.string, p.fret))) and k.lit(now))
    return lit, len(asked)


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


def state(answers: Iterable[Answer], now: datetime) -> dict:
    """Everything the screen draws."""
    answers = list(answers)
    known, stage = replay(answers)
    positions = []
    for p in POSITIONS:
        k = known.get((p.string, p.fret))
        positions.append({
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
    counts = [_count(known, i, now) for i in range(len(STAGES))]
    return {
        "strings": [{"name": name, "open": midi, "last_fret": last}
                    for name, midi, last in STRINGS],
        "positions": positions,
        "stage": stage,
        "stages": [{"name": name, "lit": lit, "total": total}
                   for name, (lit, total) in zip(STAGES, counts, strict=True)],
        "lit": counts[-1][0],
        "total": counts[-1][1],
        "rounds": rounds(answers),
        "limits": {"instant_s": INSTANT_S, "quick_s": QUICK_S, "slow_s": SLOW_S,
                   "start_s": START_S, "fade_days": FADE_DAYS},
        "tunings": {name: offsets(name) for name in tuning.KNOWN_TUNINGS},
    }
