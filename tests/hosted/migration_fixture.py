"""A FIXTURE repo for the Phase 6 migration tests (docs/09 section 8).

Built in `tmp_path` out of tiny generated WAVs. Nothing here reads, copies or uploads the
owner's real `songs/`, `setlists/` or `practice/` data: every slug, title and rep below is
invented for the test.

Shape of the fixture (chosen so each migration rule has something to bite on):

* `alpha`: audio; nested sections (`solo` contains `lick`), a `whole-song` entry, a section
  with its own ladder overrides, tempo + loudness declarations, a practice block, patch cues.
* `beta`: audio; only the whole-song section; a bare minimum `song.yaml`.
* `gamma`: a `song.yaml` whose audio file is absent (a "needs audio" song).
* `setlists/gig.yaml`: alpha with an explicit shift, beta with none, gamma last.
* `practice/reps.jsonl`: reps on alpha/beta, a retraction, reps tagged with the setlist, and
  reps on `lost-song`, a slug with no song directory at all (it must become a tombstone).
"""

from __future__ import annotations

import io
import math
import struct
import wave
from pathlib import Path

from woodshed import ledger
from woodshed.hosted.storage.blobs import AudioInfo, NotAudio
from woodshed.library import Repo
from woodshed.manifest import (
    Loudness,
    PatchChange,
    PracticeDefaults,
    Recording,
    Section,
    Setlist,
    SetlistEntry,
    Song,
    Tempo,
    hash_file,
    save_setlist,
    save_song,
)

RATE = 8000


def wav_bytes(freq: float, seconds: float) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        n = int(RATE * seconds)
        w.writeframes(b"".join(
            struct.pack("<h", int(6000 * math.sin(2 * math.pi * freq * i / RATE)))
            for i in range(n)))
    return buf.getvalue()


def wav_probe(path) -> AudioInfo:
    """Stands in for ffprobe: reads the generated WAV's own header."""
    try:
        with wave.open(str(path), "rb") as w:
            return AudioInfo(ext="wav", duration_s=w.getnframes() / w.getframerate(),
                             sample_rate=w.getframerate(), channels=w.getnchannels())
    except (wave.Error, EOFError) as exc:
        raise NotAudio("not a wav") from exc


def _section(id, name, start, end, *, target=100.0, snapped="free", **kw) -> Section:
    return Section(id=id, name=name, start_s=start, end_s=end, snapped=snapped,
                   target_speed=target, **kw)


def _write_song(repo: Repo, song: Song, audio: bytes | None) -> None:
    folder = repo.song_dir(song.slug)
    (folder / "audio").mkdir(parents=True, exist_ok=True)
    if audio is not None:
        (folder / song.recording.file).write_bytes(audio)
    save_song(song, folder / "song.yaml")


def build_repo(root: Path) -> Repo:
    repo = Repo(root=root)
    repo.root.mkdir(parents=True, exist_ok=True)
    (root / "woodshed.toml").write_text("", encoding="utf-8")  # a root marker for find_root

    # alpha ---------------------------------------------------------------------------
    audio_a = wav_bytes(220.0, 6.0)
    path_a = root / "_a.wav"
    path_a.write_bytes(audio_a)
    alpha = Song(
        slug="alpha", title="Alpha Song", artist="The Fixtures", album="Test Pressing",
        recording=Recording(file="audio/alpha.wav", sha256=hash_file(path_a), duration_s=6.0,
                            tuning="E standard", spotify_id="sp-alpha", source="generated"),
        tempo=Tempo(bpm=120.0, source="tapped", grid_offset_s=0.25, time_signature="4/4",
                    confidence=0.8),
        loudness=Loudness(integrated_lufs=-14.5, peak_dbfs=-1.25, source="measured"),
        practice=PracticeDefaults(start_speed=40.0, ladder_step=10.0, reps_to_advance=2,
                                  pre_roll_beats=2.0, pre_roll_every_pass=True,
                                  loop_crossfade_ms=5.0),
        sections=[
            _section("whole-song", "Whole song", 0.0, 6.0, full_song=True,
                     counts_toward_readiness=False),
            _section("solo", "Solo", 1.0, 4.0, snapped="beat", target=90.0,
                     notes="watch the bend"),
            _section("lick", "Lick", 2.0, 3.0, target=100.0, start_speed=60.0, ladder_step=20.0,
                     reps_to_advance=1, lead_in_beats=1),
        ],
        patch_changes=[PatchChange(at_s=0.5, patch="U01-1"), PatchChange(at_s=3.5, patch="U02-3")],
    )
    _write_song(repo, alpha, audio_a)
    path_a.unlink()

    # beta ----------------------------------------------------------------------------
    audio_b = wav_bytes(330.0, 4.0)
    path_b = root / "_b.wav"
    path_b.write_bytes(audio_b)
    beta = Song(
        slug="beta", title="Beta Song", artist="The Fixtures",
        recording=Recording(file="audio/beta.wav", sha256=hash_file(path_b), duration_s=4.0,
                            tuning="D standard"),
        sections=[_section("whole-song", "Whole song", 0.0, 4.0, full_song=True)],
    )
    _write_song(repo, beta, audio_b)
    path_b.unlink()

    # gamma: a song.yaml with no audio on disk -----------------------------------------
    gamma = Song(
        slug="gamma", title="Gamma Song", artist="The Fixtures",
        recording=Recording(file="audio/gamma.wav", sha256="", duration_s=0.0,
                            tuning="E standard"),
    )
    _write_song(repo, gamma, None)

    # one setlist ------------------------------------------------------------------------
    repo.setlists_dir.mkdir(parents=True, exist_ok=True)
    save_setlist(
        Setlist(name="Gig", tuning="Eb standard", venue="The Shed",
                notes="bring the long cable",
                songs=[SetlistEntry(slug="alpha", shift=-1), SetlistEntry(slug="beta"),
                       SetlistEntry(slug="gamma", shift=0)]),
        repo.setlists_dir / "gig.yaml")

    # the ledger ---------------------------------------------------------------------------
    n = [0]

    def rep(song, section, speed, *, minute, clean=True, passed=True, setlist=None, loop_s=9.0,
            day=10, semitones=0, source="ui", **extra):
        n[0] += 1
        ledger.append(repo, ledger.Rep(
            id=extra.pop("id", f"rep-{n[0]:03d}"), t=f"2026-12-{day:02d}T10:{minute:02d}:00Z",
            song=song, section=section, speed=speed, semitones=semitones, passed=passed,
            clean=clean, loop_s=loop_s, setlist=setlist, source=source, **extra))

    for i, speed in enumerate((40.0, 40.0, 50.0, 50.0, 60.0)):
        rep("alpha", "solo", speed, minute=i, setlist="gig", semitones=-1)
    rep("alpha", "solo", 60.0, minute=5, clean=False, setlist="gig", semitones=-1)
    rep("alpha", "solo", 70.0, minute=6, id="solo-70-oops", setlist="gig", semitones=-1)
    rep("alpha", "solo", 70.0, minute=7, id="retract-1", retracted=True,
        retracts="solo-70-oops", setlist="gig", semitones=-1)
    for i in range(3):
        rep("alpha", "lick", 100.0, minute=10 + i, day=11, source="midi")
    rep("alpha", "whole-song", 80.0, minute=0, day=12, loop_s=6.0, source="keyboard")
    rep("alpha", "gone-section", 55.0, minute=1, day=12)  # a deleted section's key survives
    for i in range(4):
        rep("beta", "whole-song", 70.0 + i, minute=i, day=13, loop_s=4.0)
    rep("beta", "whole-song", 100.0, minute=9, day=13, passed=False, clean=False)
    for i in range(2):
        rep("lost-song", "intro", 100.0, minute=i, day=14)
    rep("lost-song", "intro", 100.0, minute=5, day=14, id="lost-oops")
    rep("lost-song", "intro", 100.0, minute=6, day=14, id="lost-undo", retracted=True,
        retracts="lost-oops")
    return repo
