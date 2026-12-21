"""Docs/09 task 2.3: `next_up_from`, `render_clip` + `render_key`, `fit_span`.

Each core takes plain values and touches no `Repo`; the old repo-bound
functions are thin wrappers and keep their own suites unchanged.
"""

from __future__ import annotations

import dataclasses
from datetime import UTC, date, datetime
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

import woodshed.render as render_module
from woodshed.beats import fit_span
from woodshed.ledger import Rep
from woodshed.manifest import Recording, Section, Song, Tempo
from woodshed.practice import next_up, next_up_from
from woodshed.render import RenderSpec, render_clip, render_key

# ── next_up_from ─────────────────────────────────────────────────────────


@dataclasses.dataclass
class _Cfg:
    weight_gap: float = 1.0
    weight_cold: float = 1.0
    weight_gig: float = 1.0


def _song(slug: str = "a") -> Song:
    return Song(
        slug=slug, title=slug, artist="x", album=None,
        recording=Recording(file="audio/t.wav", sha256="a" * 64, duration_s=100.0,
                            tuning="E standard"),
        tempo=Tempo(bpm=120.0, source="manual", grid_offset_s=0.0, time_signature="4/4"),
        sections=[
            Section(id="s1", name="S1", start_s=1.0, end_s=5.0, snapped="free", target_speed=100.0),
            Section(id="s2", name="S2", start_s=6.0, end_s=9.0, snapped="free", target_speed=100.0),
        ],
    )


NOW = datetime(2026, 9, 10, tzinfo=UTC)


def _rep(slug: str, section: str, speed: float) -> Rep:
    return Rep(id=f"{slug}{section}{speed}", t="2026-09-09T12:00:00Z", song=slug, section=section,
               speed=speed, semitones=0, passed=True, clean=True, loop_s=4.0, setlist=None,
               source="ui")


def test_next_up_from_ranks_never_played_first_without_a_repo() -> None:
    reps = [_rep("a", "s1", 100.0)] * 3
    ranked = next_up_from([_song()], reps, _Cfg(), now=NOW, is_next_gig=False)
    assert [r.section_id for r in ranked] == ["s2", "s1"]
    assert all(r.gig == 0.0 for r in ranked)


def test_next_up_from_gig_flag_adds_the_gig_weight() -> None:
    ranked = next_up_from([_song()], [], _Cfg(weight_gig=2.5), now=NOW, is_next_gig=True)
    assert {r.gig for r in ranked} == {2.5}
    assert all(r.score == r.gap + r.cold + r.gig for r in ranked)


def test_next_up_from_empty_songs_is_empty() -> None:
    assert next_up_from([], [], _Cfg(), now=NOW, is_next_gig=False) == []


def test_next_up_wrapper_matches_the_core(tmp_path: Path) -> None:
    from woodshed.library import Repo
    from woodshed.manifest import Setlist, SetlistEntry, save_setlist, save_song

    repo = Repo(root=tmp_path)
    song = _song()
    (repo.song_dir(song.slug) / "audio").mkdir(parents=True, exist_ok=True)
    repo.setlists_dir.mkdir(parents=True, exist_ok=True)
    save_song(song, repo.song_dir(song.slug) / "song.yaml")
    sl = Setlist(name="Gig", tuning="E standard", date=date(2026, 9, 20),
                 songs=[SetlistEntry(slug="a"), SetlistEntry(slug="missing")])
    save_setlist(sl, repo.setlists_dir / "gig.yaml")
    reps = [_rep("a", "s1", 50.0)]
    assert next_up(repo, sl, reps, _Cfg(), now=NOW) == next_up_from(
        [song], reps, _Cfg(), now=NOW, is_next_gig=True
    )


# ── render_key ───────────────────────────────────────────────────────────


def _spec(**kw) -> RenderSpec:
    base = dict(blob_sha256="b" * 64, start_s=10.0, end_s=20.0, pre_roll_s=2.0,
                crossfade_ms=10.0, pre_roll_every_pass=False, speed_pct=60.0, shift=-1,
                codec="opus", rubberband_version="4.0.0")
    base.update(kw)
    return RenderSpec(**base)


_CHANGES = {
    "blob_sha256": "c" * 64, "start_s": 10.001, "end_s": 20.001, "pre_roll_s": 2.5,
    "crossfade_ms": 12.0, "pre_roll_every_pass": True, "speed_pct": 62.5, "shift": 1,
    "codec": "flac", "rubberband_version": "3.3.0", "renderer_version": 99,
}


def test_render_key_is_32_hex_and_stable() -> None:
    key = render_key(_spec())
    assert len(key) == 32 and int(key, 16) >= 0
    assert key == render_key(_spec())


@pytest.mark.parametrize("field,value", list(_CHANGES.items()))
def test_render_key_changes_when_any_one_field_changes(field: str, value) -> None:
    assert render_key(_spec(**{field: value})) != render_key(_spec())


def test_every_spec_field_is_covered_by_the_change_table() -> None:
    assert {f.name for f in dataclasses.fields(RenderSpec)} == set(_CHANGES)


def test_render_key_has_no_section_id_so_identical_spans_share_a_file() -> None:
    # Two users' sections with different ids but the same span build the same spec.
    a = _spec()
    b = RenderSpec(**dataclasses.asdict(a))
    assert render_key(a) == render_key(b)
    assert "section_id" not in {f.name for f in dataclasses.fields(RenderSpec)}


def test_render_key_speed_formats_like_g() -> None:
    assert render_key(_spec(speed_pct=60.0)) == render_key(_spec(speed_pct=60))


# ── render_clip ──────────────────────────────────────────────────────────


def _fake_run(calls: list):
    def fake_run(argv, **kwargs):
        calls.append(list(argv))
        dest = Path(argv[-1])
        dest.parent.mkdir(parents=True, exist_ok=True)
        if "--time" in argv:
            ramp = np.linspace(-1.0, 1.0, 8000, dtype=np.float32)[:, None]
            render_module._write_wav(dest, ramp, 8000)
        else:
            dest.write_bytes(b"fake audio bytes")
        return SimpleNamespace(returncode=0, stderr=b"")
    return fake_run


def test_render_clip_runs_the_engine_argv_without_a_repo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list = []
    monkeypatch.setattr(render_module.subprocess, "run", _fake_run(calls))
    src = tmp_path / "in.wav"
    src.write_bytes(b"x")
    dest = tmp_path / "out" / "r.flac"
    spec = _spec(codec="flac", start_s=60.0, end_s=90.0, pre_roll_s=1.0, speed_pct=50.0, shift=2)

    out = render_clip(spec, src, dest, ffmpeg="ffmpeg", rubberband="rubberband")

    assert out == dest and dest.read_bytes() == b"fake audio bytes"
    cut, stretch, encode = calls
    assert cut[cut.index("-ss") + 1] == "59.000000"
    assert stretch[stretch.index("--time") + 1] == "2.000000"
    assert stretch[stretch.index("--pitch") + 1] == "2"
    assert "--formant" in stretch and "--fine" in stretch
    assert encode[0] == "ffmpeg"


def test_render_clip_opus_encode_uses_libopus(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list = []
    monkeypatch.setattr(render_module.subprocess, "run", _fake_run(calls))
    src = tmp_path / "in.wav"
    src.write_bytes(b"x")
    render_clip(_spec(), src, tmp_path / "r.ogg", ffmpeg="ffmpeg", rubberband="rubberband")
    encode = calls[-1]
    assert "libopus" in encode and "160k" in encode


def test_render_clip_rejects_unknown_codec(tmp_path: Path) -> None:
    from woodshed.errors import WoodshedError

    with pytest.raises(WoodshedError):
        render_clip(_spec(codec="mp3"), tmp_path / "i", tmp_path / "o",
                    ffmpeg="ffmpeg", rubberband="rubberband")


# ── fit_span ─────────────────────────────────────────────────────────────


def _clicks(bpm: float = 120.0, seconds: float = 12.0, sr: int = 22050) -> np.ndarray:
    n = int(seconds * sr)
    x = np.zeros(n, dtype=np.float32)
    step = int(sr * 60.0 / bpm)
    for i in range(0, n - 200, step):
        x[i:i + 200] = np.hanning(200).astype(np.float32)
    return x


def test_fit_span_returns_source_second_beats_offset_by_start() -> None:
    sr = 22050
    payload = fit_span(_clicks(), sr, start_s=100.0, bpm_prior=120.0, section_id="s")
    assert payload["section_id"] == "s"
    assert payload["analysis_start_s"] == 100.0
    assert payload["analysis_end_s"] == pytest.approx(112.0, abs=0.01)
    assert payload["beats"] and all(100.0 <= b <= 112.1 for b in payload["beats"])
    assert payload["bpm"] == pytest.approx(120.0, rel=0.03)
    assert set(payload) >= {"version", "bpm", "pulse_bpm", "beats", "wander_ms", "pulse_ratio"}
