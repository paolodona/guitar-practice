"""DB rows <-> the pure domain models (docs/09 section 4.1, Phase 2.2)."""

from __future__ import annotations

import json

from woodshed import ledger, sections
from woodshed.hosted import domain
from woodshed.hosted.db import models

T = "2026-01-01T00:00:00Z"


def _song(**kw) -> models.Song:
    base = dict(id="s1", owner_id="u1", title="Can't Stop", artist="RHCP",
                recording_tuning="Eb standard", blob_sha256="ab" * 32)
    base.update(kw)
    return models.Song(**base)


def _section(**kw) -> models.Section:
    base = dict(id="r1", user_id="u1", song_id="s1", key="1431dc68", name="Solo",
                start_s=10.0, end_s=20.0, snapped="bar", target_speed=100.0)
    base.update(kw)
    return models.Section(**base)


def test_song_round_trip_uses_the_id_as_slug() -> None:
    blob = models.AudioBlob(sha256="ab" * 32, bytes=1, ext="flac", duration_s=200.0)
    song = domain.song_from_rows(
        _song(tempo_bpm=116.0, tempo_source="tapped", grid_offset_s=0.5,
              loudness_lufs=-14.0, loudness_peak_dbfs=-1.0, loudness_source="measured",
              album="A", spotify_id="sp", source_note="rip"),
        sections=[_section()], blob=blob,
    )
    assert song.slug == "s1" and song.title == "Can't Stop" and song.artist == "RHCP"
    assert song.album == "A"
    assert song.recording.tuning == "Eb standard"
    assert song.recording.sha256 == "ab" * 32
    assert song.recording.duration_s == 200.0
    assert song.recording.spotify_id == "sp" and song.recording.source == "rip"
    assert (song.tempo.bpm, song.tempo.source, song.tempo.grid_offset_s) == (116.0, "tapped", 0.5)
    assert (song.loudness.integrated_lufs, song.loudness.source) == (-14.0, "measured")
    [sec] = song.sections
    assert (sec.id, sec.name, sec.start_s, sec.end_s) == ("1431dc68", "Solo", 10.0, 20.0)
    assert sec.snapped == "bar"
    assert sec.counts_toward_readiness is True and sec.full_song is False
    assert sec.start_speed is None


def test_sections_feed_the_pure_modules_unchanged() -> None:
    song = domain.song_from_rows(
        _song(), sections=[_section(key="a"), _section(id="r2", key="b", start_s=12.0, end_s=15.0)]
    )
    lanes = sections.assign_lanes(song.sections)
    assert set(lanes) == {"a", "b"}


def test_needs_audio_song_has_no_blob() -> None:
    song = domain.song_from_rows(_song(blob_sha256=None))
    assert song.recording.sha256 == "" and song.recording.duration_s == 0.0


def test_section_defaults_and_flags() -> None:
    sec = domain.section_from_row(
        _section(snapped=None, target_speed=None, counts_toward_readiness=0, full_song=1,
                 lead_in_beats=2, reps_to_advance=5, ladder_step=2.5, start_speed=40.0, notes="n")
    )
    assert sec.snapped == "free" and sec.target_speed == 100.0
    assert sec.counts_toward_readiness is False and sec.full_song is True
    assert (sec.lead_in_beats, sec.reps_to_advance, sec.ladder_step) == (2, 5, 2.5)
    assert (sec.start_speed, sec.notes) == (
        40.0, "n")


def test_settings_and_tempo_override_and_cues() -> None:
    settings = models.UserSongSettings(
        user_id="u1", song_id="s1",
        practice_json=json.dumps({"start_speed": 60.0, "pre_roll_beats": 2}),
        tempo_override_json=json.dumps({"bpm": 117.5, "grid_offset_s": 0.25}),
    )
    cues = [
        models.Cue(user_id="u1", song_id="s1", at_s=30.0, driver="gx100",
                   payload_json=json.dumps({"patch": "U01-1"})),
        models.Cue(user_id="u1", song_id="s1", at_s=5.0, driver="gx100",
                   payload_json=json.dumps({"patch": "U02-1"})),
        models.Cue(user_id="u1", song_id="s1", at_s=7.0, driver="other", payload_json="{}"),
    ]
    song = domain.song_from_rows(_song(tempo_bpm=116.0), settings=settings, cues=cues)
    assert song.practice.start_speed == 60.0 and song.practice.pre_roll_beats == 2
    assert song.practice.ladder_step == 5.0  # untouched default
    assert (song.tempo.bpm, song.tempo.grid_offset_s) == (117.5, 0.25)
    assert [(c.at_s, c.patch) for c in song.patch_changes] == [(5.0, "U02-1"), (30.0, "U01-1")]


def test_missing_tuning_derives_zero_not_a_guess() -> None:
    row = _song(recording_tuning=None)
    assert domain.derived_shift("Eb standard", row.recording_tuning) == 0
    assert domain.derived_shift(None, "Eb standard") == 0
    assert domain.derived_shift("Eb standard", "E standard") == -1
    # The adapted Song carries a placeholder the derivation must not trust.
    song = domain.song_from_rows(row)
    assert song.recording.tuning_known is False


def test_rep_round_trip() -> None:
    row = models.Rep(id="a" * 32, user_id="u1", song_id="s1", section_key="k", t=T,
                     speed=75.0, semitones=-1, pass_=1, clean=1, loop_s=9.5,
                     setlist_id="L1", source="ui")
    rep = domain.rep_from_row(row)
    assert rep == ledger.Rep(id="a" * 32, t=T, song="s1", section="k", speed=75.0,
                             semitones=-1, passed=True, clean=True, loop_s=9.5,
                             setlist="L1", source="ui")
    back = domain.rep_to_row(rep, user_id="u1")
    assert (back.id, back.user_id, back.song_id, back.section_key, back.pass_, back.clean) == (
        "a" * 32, "u1", "s1", "k", 1, 1)
    assert back.retracted == 0 and back.retracts is None


def test_rep_nulls_and_retraction() -> None:
    row = models.Rep(id="r", user_id="u1", song_id="s1", section_key="k", t="t", speed=50.0,
                     pass_=0, clean=None, loop_s=None, source=None, retracted=1, retracts="a")
    rep = domain.rep_from_row(row)
    assert rep.passed is False and rep.clean is False and rep.loop_s == 0.0
    assert rep.setlist is None and rep.source == "ui"
    assert rep.retracted is True and rep.retracts == "a"
    back = domain.rep_to_row(rep, user_id="u1")
    assert back.retracted == 1 and back.retracts == "a" and back.pass_ == 0


def test_reps_feed_clean_by_speed() -> None:
    rows = [models.Rep(id=str(i), user_id="u1", song_id="s1", section_key="k", t="t", speed=80.0,
                       pass_=1, clean=1) for i in range(3)]
    reps = [domain.rep_from_row(r) for r in rows]
    assert ledger.clean_by_speed(reps, "s1", "k") == {80.0: 3}
