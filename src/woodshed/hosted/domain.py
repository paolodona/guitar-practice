"""DB rows <-> the pure domain models (docs/09 section 4.1).

The only adapter between SQLModel rows and `manifest.Song` / `ledger.Rep`, so
`practice`, `ledger`, `ladder` and `sections` run unchanged on hosted data.
A song's `slug` is its row id; a rep's `song` is the same id.

Three choices worth knowing:

* A song with no `recording_tuning` is adapted with a placeholder
  ("E standard", pitch 0) because `manifest.Recording.tuning` is required, and
  flagged `tuning_known=False`. The *derivation* must not trust the
  placeholder -- use `derived_shift`, which returns 0 when either tuning is
  missing, rather than `effective_shift` on such a song.
* `Rep.clean` / `loop_s` / `source` may be NULL in the table; the domain
  dataclass needs values, so they become False / 0.0 / "ui".
* `ledger.Rep.passed` <-> the column `pass` (`models.Rep.pass_`).
"""

from __future__ import annotations

import json
from collections.abc import Iterable

from woodshed import tuning
from woodshed.hosted.db import models
from woodshed.ledger import Rep
from woodshed.manifest import (
    Loudness,
    PatchChange,
    PracticeDefaults,
    Recording,
    Section,
    Song,
    Tempo,
)

__all__ = [
    "GAIN_CLAMP_DB",
    "PLACEHOLDER_TUNING",
    "combined_gain_db",
    "scaled_target_speed",
    "derived_shift",
    "rep_from_row",
    "rep_to_row",
    "section_from_row",
    "song_from_rows",
]

PLACEHOLDER_TUNING = "E standard"
_PATCH_DRIVER = "gx100"


def derived_shift(setlist_tuning: str | None, recording_tuning: str | None) -> int:
    """`tuning.default_shift`, except a missing tuning on either side derives 0
    -- never a guess that would silently move a record nobody described."""
    if not setlist_tuning or not recording_tuning:
        return 0
    return tuning.default_shift(setlist_tuning, recording_tuning)


GAIN_CLAMP_DB = 24.0


def combined_gain_db(loudness_gain_db: float, entry_gain_db: float) -> float:
    """The playback gain the player applies: the loudness correction plus the setlist
    entry's resolved `gain_db` (override > entry default > 0), clamped to +-24 dB.
    Both stay playback-time gains; neither is ever rendered into audio."""
    return max(-GAIN_CLAMP_DB, min(GAIN_CLAMP_DB, loudness_gain_db + entry_gain_db))


def scaled_target_speed(target_speed: float, tempo_pct: float) -> float:
    """THE one place a setlist `tempo_pct` touches readiness (owner question Q7 is still
    open, so the interpretation lives here and nowhere else): the readiness target is
    `target_speed * tempo_pct / 100` -- a band that plays the song at 80 % asks for 80 % of
    the section's target. Only readiness uses it; the section payload keeps the real target."""
    return target_speed * tempo_pct / 100.0


def section_from_row(row: models.Section) -> Section:
    """`sections.key` becomes `Section.id` (the key is what reps name)."""
    return Section(
        id=row.key,
        name=row.name,
        start_s=row.start_s,
        end_s=row.end_s,
        snapped=row.snapped or "free",  # type: ignore[arg-type]
        target_speed=100.0 if row.target_speed is None else row.target_speed,
        start_speed=row.start_speed,
        ladder_step=row.ladder_step,
        reps_to_advance=row.reps_to_advance,
        notes=row.notes,
        counts_toward_readiness=bool(row.counts_toward_readiness),
        lead_in_beats=row.lead_in_beats,
        full_song=bool(row.full_song),
    )


def _json_dict(text: str | None) -> dict:
    if not text:
        return {}
    value = json.loads(text)
    return value if isinstance(value, dict) else {}


def song_from_rows(
    song: models.Song,
    *,
    sections: Iterable[models.Section] = (),
    settings: models.UserSongSettings | None = None,
    cues: Iterable[models.Cue] = (),
    blob: models.AudioBlob | None = None,
) -> Song:
    """One user's view of a song: declarations from `songs`, plus that user's
    own sections, practice defaults, tempo override and cues. A member's
    `tempo_override_json` (bpm / grid_offset_s) wins over the owner's tempo."""
    tempo_fields: dict = {
        "bpm": song.tempo_bpm,
        "source": song.tempo_source or "manual",
        "grid_offset_s": song.grid_offset_s,
        "time_signature": song.time_signature,
        "confidence": song.tempo_confidence,
    }
    if settings is not None:
        override = _json_dict(settings.tempo_override_json)
        for k in ("bpm", "grid_offset_s"):
            if k in override:
                tempo_fields[k] = override[k]
    practice = PracticeDefaults(**_json_dict(settings.practice_json if settings else None))
    patches = sorted(
        (
            PatchChange(at_s=c.at_s, patch=p)
            for c in cues
            if c.driver == _PATCH_DRIVER and (p := _json_dict(c.payload_json).get("patch"))
        ),
        key=lambda pc: pc.at_s,
    )
    return Song(
        slug=song.id,
        title=song.title,
        artist=song.artist or "",
        album=song.album,
        recording=Recording(
            file="",
            sha256=song.blob_sha256 or "",
            duration_s=(blob.duration_s or 0.0) if blob is not None else 0.0,
            tuning=song.recording_tuning or PLACEHOLDER_TUNING,
            spotify_id=song.spotify_id,
            source=song.source_note,
            tuning_known=bool(song.recording_tuning),
        ),
        tempo=Tempo(**tempo_fields),
        loudness=Loudness(
            integrated_lufs=song.loudness_lufs,
            peak_dbfs=song.loudness_peak_dbfs,
            source=song.loudness_source or "manual",  # type: ignore[arg-type]
        ),
        practice=practice,
        sections=[section_from_row(s) for s in sections],
        patch_changes=patches,
    )


def rep_from_row(row: models.Rep) -> Rep:
    return Rep(
        id=row.id,
        t=row.t,
        song=row.song_id,
        section=row.section_key,
        speed=row.speed,
        semitones=row.semitones,
        passed=bool(row.pass_),
        clean=bool(row.clean),
        loop_s=row.loop_s or 0.0,
        setlist=row.setlist_id,
        source=row.source or "ui",  # type: ignore[arg-type]
        retracted=bool(row.retracted),
        retracts=row.retracts,
        rewind_to=row.rewind_to,
    )


def rep_to_row(rep: Rep, *, user_id: str) -> models.Rep:
    """The row to append for *rep* (`received_at` defaults to now)."""
    return models.Rep(
        id=rep.id,
        user_id=user_id,
        song_id=rep.song,
        section_key=rep.section,
        t=rep.t,
        speed=rep.speed,
        semitones=rep.semitones,
        pass_=int(rep.passed),
        clean=int(rep.clean),
        loop_s=rep.loop_s,
        setlist_id=rep.setlist,
        source=rep.source,
        retracted=int(rep.retracted),
        retracts=rep.retracts,
        rewind_to=rep.rewind_to,
    )
