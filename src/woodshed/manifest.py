"""Pydantic models and load/save for `song.yaml` and `setlist.yaml`.

This is the parsing boundary named in CLAUDE.md's "Layering" section: pydantic
is scoped to this module (and the later `setlist.py`) precisely because the
validators that matter here -- a bare-string or mapping setlist entry, the
shift range, `end_s > start_s` -- are exactly what it does well. Nothing above
this module in the dependency graph should need to import pydantic.

`song.yaml` and `setlist.yaml` are *declarations* (see docs/02-data-model.md):
what is true about a song and what you intend, never a derived or measured
value. Every model here is therefore ``extra="allow"`` -- a hand-added field
that a future version of the app will read must not be silently dropped by
an older version's round trip -- except for the two places where a wrong
value would be silently harmful: a section whose `end_s` does not exceed its
`start_s` (a zero- or negative-length loop), and a setlist entry's `shift`
outside the +/-`tuning.MAX_SHIFT` range. Those two are validated at the model
itself, not left to a caller, because a range enforced in only one of several
write paths is not enforced.
"""

from __future__ import annotations

import hashlib
from datetime import date as _date
from pathlib import Path
from typing import TYPE_CHECKING, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

from woodshed.errors import WoodshedError
from woodshed.tuning import MAX_SHIFT, pitch_of

if TYPE_CHECKING:
    # Only for type hints -- library.py (B1) owns Repo, and importing it for
    # real here would create a dependency this module does not otherwise
    # need. Never evaluated at runtime.
    from woodshed.library import Repo

__all__ = [
    "Recording",
    "Tempo",
    "Loudness",
    "PracticeDefaults",
    "Section",
    "Song",
    "SetlistEntry",
    "Setlist",
    "load_song",
    "save_song",
    "load_setlist",
    "save_setlist",
    "hash_file",
    "check_binding",
    "effective_pre_roll_beats",
    "whole_song_section",
    "ensure_deletable",
]


class Recording(BaseModel):
    """The commercial recording a song's sections are measured against."""

    model_config = ConfigDict(extra="allow")

    file: str  # relative to the song dir, e.g. "audio/cant-stop.flac"
    sha256: str
    duration_s: float
    tuning: str  # what the RECORD is in -- not what you play it in
    spotify_id: str | None = None
    source: str | None = None  # free text: where the bytes came from

    @model_validator(mode="after")
    def _check_tuning(self) -> Recording:
        # Fails fast at the model, so `woodshed add`/`--tuning`, a POST body
        # and a hand-edited song.yaml all go through the identical check --
        # tuning.pitch_of already knows every valid name and raises
        # WoodshedError naming them, so nothing here duplicates that list.
        pitch_of(self.tuning)
        return self


class Tempo(BaseModel):
    """How source seconds map onto bars for display. Never load-bearing for
    where a section actually starts -- see CLAUDE.md's seconds-not-bars
    invariant.

    Every field defaults, so a song no analysis has ever touched -- a
    hand-authored song.yaml, a future library-scan import -- parses to the
    degrade state docs/02-data-model.md documents explicitly: "if tempo.bpm
    is 0 or absent, the app still works: no grid, no bar ruler, free-dragged
    boundaries." ``bpm <= 0`` is what every grid consumer (`analyze.
    beat_grid`, the front end's bar ruler) checks -- 0 and "the key was
    never there" collapse to the same value here rather than needing two
    separate checks everywhere else.
    """

    model_config = ConfigDict(extra="allow")

    bpm: float = 0.0
    source: Literal["detected", "refined", "tapped", "manual"] = "manual"
    grid_offset_s: float = 0.0  # where bar 1 beat 1 lands in the FILE
    time_signature: str = "4/4"
    confidence: float | None = None  # null when typed by hand


class Loudness(BaseModel):
    """How loud the source recording actually is, measured once so playback
    can correct for it -- see `woodshed.loudness` and CLAUDE.md's "gain is
    applied at playback time only" invariant.

    Same degrade shape as `Tempo`: every field defaults, so a song no
    analysis has ever touched parses to the sentinel state. Real program
    material is always quieter than digital full scale, so `0.0` can never
    collide with a genuine measurement -- `integrated_lufs >= 0.0` (and
    `peak_dbfs >= 0.0`) is what `woodshed.loudness.gain_db` checks, the same
    "0 and 'never measured' collapse to one value" trick `Tempo.bpm` uses.
    """

    model_config = ConfigDict(extra="allow")

    integrated_lufs: float = 0.0  # sentinel: never measured
    peak_dbfs: float = 0.0  # sentinel: never measured
    source: Literal["measured", "manual"] = "manual"


class PracticeDefaults(BaseModel):
    """Song-level defaults for the practice view. Every field has a sane
    fallback so a song written before a field existed still loads."""

    model_config = ConfigDict(extra="allow")

    start_speed: float = 50.0
    ladder_step: float = 5.0
    reps_to_advance: int = 3
    pre_roll_beats: float = 4.0
    pre_roll_every_pass: bool = False
    loop_crossfade_ms: float = 10.0


class Section(BaseModel):
    """A practice target: an arbitrary span of the recording, not a tile.

    Sections may overlap and nest to any depth -- see docs/02-data-model.md.
    Containment, lanes and order are all derived (by `sections.py`) from the
    spans; nothing about the nesting is stored here.
    """

    model_config = ConfigDict(extra="allow")

    id: str
    name: str
    start_s: float
    end_s: float
    snapped: Literal["beat", "bar", "free"]
    target_speed: float
    # The ladder's Start for THIS section -- None means "nobody set one", and
    # `effective_start_speed` below then answers with the default (100 for the
    # whole song, 60 for any other section; Paolo, 2026-12-22). Not the song's
    # `practice.start_speed` any more: that is 50 on every song migrate-local
    # imported, written by a tool default, never by a person.
    # Added live 2026-09-06, Paolo: docs/02-data-model.md's own solo-tapping
    # example already said "Start at 45%" in a *note* with nowhere real to
    # put the number -- server.py's _section_starting_speed resolved every
    # section from the flat song-level default until this landed.
    start_speed: float | None = None
    ladder_step: float | None = None  # per-section override of the song default
    reps_to_advance: int | None = None
    notes: str | None = None
    counts_toward_readiness: bool = True
    # Phase 1, G2: docs/00-spec.md:98 lists this as a per-section field; an
    # earlier draft of the model omitted it. None means "use the song's
    # own practice.pre_roll_beats" -- see effective_pre_roll_beats below,
    # the one place that precedence is resolved.
    lead_in_beats: int | None = None
    # The whole-song entry: a section spanning the full recording, kept
    # ONLY so its reps are counted like any other section's -- never a
    # real practice target to cycle through with next_section/prev_section
    # (excluded in web/screens/practice.js's gotoSibling), and never a
    # contributor to song_readiness (practice.py's song_readiness excludes
    # it explicitly): being the longest possible span, it would otherwise
    # always win sections.coverage_readiness's "longest covering span"
    # tie-break and silently override every other section's contribution
    # to the readiness bar. A single field carries both consequences so
    # creating one is a single, self-documenting decision rather than two
    # flags a caller has to remember to set together
    # (counts_toward_readiness would also need to be false, and nothing
    # enforces that pairing if it were two separate fields).
    full_song: bool = False

    @property
    def duration(self) -> float:
        """end_s - start_s. Required for Section to satisfy sections.Span structurally
        (see the plan's "Types and units": Span is a Protocol with id/start_s/end_s/
        duration, and Section must match it by attribute name, never .start/.end)."""
        return self.end_s - self.start_s

    @model_validator(mode="after")
    def _check_span(self) -> Section:
        # Refuse on load, don't silently accept -- a zero- or negative-length
        # loop is not a smaller section, it is a broken one. WoodshedError is
        # a plain RuntimeError subclass, so pydantic does not catch and wrap
        # it into a ValidationError: it propagates to the caller unchanged.
        if self.end_s <= self.start_s:
            raise WoodshedError(
                f"section '{self.id}': end_s ({self.end_s}) must be greater "
                f"than start_s ({self.start_s})"
            )
        return self


#: The ladder's Start when nobody has set one (Paolo, 2026-12-22): "a default rung for the whole
#: song at 85%, and for any new sections ... 60%"; the whole song moved to 100% the same
#: day. Defaults, never stored: a section keeps `start_speed: None` until a person picks a
#: Start, so changing these numbers moves every section nobody has customised, and none that
#: somebody has.
WHOLE_SONG_START_SPEED = 100.0
SECTION_START_SPEED = 60.0


def default_start_speed(section: Section) -> float:
    """What an unset Start means for this section: the whole song plays nearer full speed."""
    return WHOLE_SONG_START_SPEED if section.full_song else SECTION_START_SPEED


def effective_start_speed(section: Section) -> float:
    """The ladder's Start: the one the person set, else the default. The ONE place this
    precedence is resolved -- the hosted payload, the render rungs, the local server and the CLI
    all ask here, so no two of them can disagree about where a section starts."""
    return section.start_speed if section.start_speed is not None else default_start_speed(section)


def whole_song_section(duration_s: float) -> Section:
    """The default "Whole song" section every freshly-bound recording gets
    (`cli.py`'s `bind_song_file`, `capture.py`'s `bind_segment_to_song`/
    `bind_segment_as_new_song`) -- `full_song: true`, spanning the entire
    file, so there is always something to Practice without first having to
    draw a section by hand. `docs/02-data-model.md`'s own example already
    shows this exact shape (`id: whole-song`, `name: Whole song`,
    `full_song: true`, `target_speed: 100`) as what a hand-authored
    `song.yaml` looks like -- this makes it the default instead of
    something easy to forget to add. An ordinary `Section` in every other
    respect -- trimming its start_s/end_s (a long intro or outro) is a plain
    update -- except deletion: see `ensure_deletable` below, which both
    `woodshed section rm` and the inspector's own delete route through.
    """
    return Section(
        id="whole-song", name="Whole song", start_s=0.0, end_s=duration_s,
        snapped="free", target_speed=100.0, full_song=True,
    )


def ensure_deletable(section: Section) -> None:
    """Refuse to delete the whole-song entry (`full_song: True`).

    Every song is guaranteed one `full_song` section from the moment its
    recording is bound (`whole_song_section` above) -- it is what makes
    Practice reachable with no section drawn by hand, and its id is what
    the ledger's whole-song reps are counted against. Deleting it would
    leave a song with no default practice target and orphan those rows
    (still on disk, CLAUDE.md's ledger invariant, but with no section left
    to show them against). Trimming it (a long intro or outro) stays a
    plain update -- `start_s`/`end_s` go through `Section.model_validate`
    like any other edit -- only removal is refused, and only while
    `full_song` is still set: un-checking it first (an explicit, separate
    choice) clears the way to delete what is then an ordinary section.

    CLI (`cmd_section_rm`) and the API (`POST /api/section`, action=delete)
    both call this before removing a section, so a hand-typed command and a
    UI click are refused identically -- the same reasoning as this module's
    other checks that must not depend on which write path is used.
    """
    if section.full_song:
        raise WoodshedError(
            f"section '{section.id}': the whole-song entry (full_song: true) can't "
            "be deleted -- trim its start_s/end_s instead, or un-check 'full song' "
            "first if you mean to remove it for good"
        )


class PatchChange(BaseModel):
    """One program change on the song's own timeline (#3) -- a position in
    the immutable recording (`at_s`, CLAUDE.md's seconds-not-bars
    invariant, same exception `practice/align.yaml`/`lyrics.srt` already
    get), not a per-section field. Replaces the old per-section `patch:`
    string entirely: "one song-level timeline of program changes replaces
    N-per-section free text."

    `patch` names a GX-100 memory (e.g. `"U01-1"`). Format and reachability
    (a bare Program Change only reaches U01-1..U32-4, never a P-bank preset
    -- docs/05-foot-control.md) are validated at the point of use
    (server.py's write handler, via `gx100.memory_to_index`), not here: a
    schema-level check would make this the wrong layer to change if the
    hardware picture ever changes again, and a song.yaml should never be
    refused to load over a field this repo cannot fix by itself.
    """

    model_config = ConfigDict(extra="allow")

    at_s: float
    patch: str


class Song(BaseModel):
    """The whole of `songs/<slug>/song.yaml`."""

    model_config = ConfigDict(extra="allow")

    slug: str
    title: str
    artist: str
    album: str | None = None
    recording: Recording
    tempo: Tempo = Field(default_factory=Tempo)
    loudness: Loudness = Field(default_factory=Loudness)
    practice: PracticeDefaults = Field(default_factory=PracticeDefaults)
    sections: list[Section] = Field(default_factory=list)
    patch_changes: list[PatchChange] = Field(default_factory=list)


class SetlistEntry(BaseModel):
    """One song in a setlist: a slug, plus an optional shift override.

    Accepts either a bare string (`- cant-stop`, takes the derived shift) or
    a mapping (`- {slug: manlio, shift: 0}`). `shift: None` means "derive it
    from setlist.tuning and the song's recording.tuning"; `shift: 0` means
    "explicitly zero, don't derive" -- the two must never collapse into each
    other, which is why `shift` stays `int | None` all the way through
    instead of defaulting to `0`.
    """

    model_config = ConfigDict(extra="allow")

    slug: str
    shift: int | None = None

    @model_validator(mode="before")
    @classmethod
    def _accept_bare_string(cls, data: object) -> object:
        if isinstance(data, str):
            return {"slug": data}
        return data

    @model_validator(mode="after")
    def _check_shift_range(self) -> SetlistEntry:
        # Enforced here, at the model, so POST /api/shift and a hand-edited
        # setlist.yaml go through the identical check -- a range enforced in
        # only one of several write paths is not enforced.
        if self.shift is not None and abs(self.shift) > MAX_SHIFT:
            raise WoodshedError(
                f"setlist entry '{self.slug}': shift {self.shift:+d} is outside "
                f"the +/-{MAX_SHIFT} semitone range"
            )
        return self


class Setlist(BaseModel):
    """The whole of `setlists/<slug>.yaml`."""

    model_config = ConfigDict(extra="allow")

    name: str
    tuning: str  # THE BAND'S tuning -- what makes the transpose
    date: _date | None = None  # optional. Drives the countdown.
    venue: str = ""
    songs: list[SetlistEntry] = Field(default_factory=list)
    notes: str | None = None
    runs_target: int | None = None  # full plays of each song to be gig-ready (hosted)

    @model_validator(mode="after")
    def _check_tuning(self) -> Setlist:
        # Same reasoning as Recording._check_tuning above: a setlist created
        # via POST /api/setlist, `woodshed setlist create --tuning`, or a
        # hand-edited setlists/*.yaml all go through the identical check.
        pitch_of(self.tuning)
        return self


def load_song(path: str | Path) -> Song:
    """Load and validate a `song.yaml` file. Raises WoodshedError (via
    Section's span check) if a section has end_s <= start_s; any other
    structural problem raises pydantic's ValidationError."""
    with open(path, encoding="utf-8") as f:
        data = yaml.safe_load(f)
    return Song.model_validate(data)


def save_song(song: Song, path: str | Path) -> None:
    """Write `song.yaml` with `yaml.safe_dump(sort_keys=False)`, preserving
    the model's field order.

    This round-trips stably for files THIS APP wrote: load-then-save with no
    edit reproduces the same bytes. It does **not** preserve comments,
    quoting style or scalar style from a hand-edited file -- `safe_dump`
    cannot do that, full stop. `song.yaml` is tracked in git, so a rewrite
    that drops comments is a visible diff and one `git checkout` away from
    being reverted; that is the accepted trade (see docs/02-data-model.md and
    the plan's context file), not a bug to route around with `ruamel.yaml`.
    Durable prose about a section belongs in `notes:`, a real field this
    function does round-trip -- not in a YAML comment.
    """
    data = song.model_dump(mode="python", exclude_none=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        yaml.safe_dump(data, f, sort_keys=False, allow_unicode=True, default_flow_style=False)


def load_setlist(path: str | Path) -> Setlist:
    """Load and validate a `setlists/<slug>.yaml` file."""
    with open(path, encoding="utf-8") as f:
        data = yaml.safe_load(f)
    return Setlist.model_validate(data)


def save_setlist(setlist: Setlist, path: str | Path) -> None:
    """Write `setlists/<slug>.yaml`. Same round-trip guarantee and the same
    limits as `save_song` -- see that docstring."""
    data = setlist.model_dump(mode="python", exclude_none=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        yaml.safe_dump(data, f, sort_keys=False, allow_unicode=True, default_flow_style=False)


def hash_file(path: str | Path) -> str:
    """Streamed sha256 of a file -- never reads the whole thing into memory,
    because these are multi-hundred-megabyte lossless rips."""
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def check_binding(song: Song, repo: Repo) -> str | None:
    """Check that `song.recording` still describes a real file on disk.

    Returns None if the binding holds; otherwise a sentence naming the drift
    (missing file, or a sha256 mismatch meaning a re-rip or remaster has
    replaced the bytes `song.yaml`'s sections were measured against). Cheap
    to compute once and it is the only thing standing between a practice
    session and a silently wrong loop -- see docs/02-data-model.md.
    """
    audio_path = repo.song_dir(song.slug) / song.recording.file
    if not audio_path.exists():
        return (
            f"'{song.slug}': recording file '{song.recording.file}' is missing "
            f"-- song.yaml expects it at {audio_path}"
        )
    actual = hash_file(audio_path)
    if actual != song.recording.sha256:
        return (
            f"'{song.slug}': recording file '{song.recording.file}' has changed "
            f"since song.yaml was written (sha256 {actual[:12]}… vs "
            f"recorded {song.recording.sha256[:12]}…) -- sections may no "
            f"longer line up; re-detect the grid"
        )
    return None


def effective_pre_roll_beats(song: Song, section: Section) -> float:
    """The lead-in, in BEATS: *section*'s own `lead_in_beats` if it declares
    one, else *song*'s `practice.pre_roll_beats` default.

    Precedence only -- turning the result into seconds is
    `clock.pre_roll_seconds`'s separate job. That split keeps this function
    ignorant of `bpm`/tempo entirely: it only ever decides WHICH beats
    count wins, never what a beat is worth in seconds.
    """
    if section.lead_in_beats is not None:
        return section.lead_in_beats
    return song.practice.pre_roll_beats
