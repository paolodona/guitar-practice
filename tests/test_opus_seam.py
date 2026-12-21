"""docs/09-web-multiuser.md task 4.1: does an Opus render keep the loop seam
where the FLAC render has it?

The rule being protected is CLAUDE.md's: a loop plays from a pre-rendered,
decoded buffer with a native sample-exact loop, and the loop points come
from the clock arithmetic (`Render.loop_start` / `loop_end`), not from the
file. A lossy codec can break that in exactly one way that matters here: a
decoder that does not drop Opus's pre-skip moves every position by that
amount. This test decodes both renders with ffmpeg (which honours pre-skip)
and measures where the first impulse lands. The browser half -- does
`decodeAudioData` honour it too -- is `tools/opus-probe/`, and cannot be
run from here.

Everything is measured and printed (`pytest -s`); the numbers worth keeping
are recorded in docs/03-audio-engine.md "Cache files".
"""

from __future__ import annotations

import shutil
import subprocess
import wave
from pathlib import Path

import numpy as np
import pytest

from woodshed.clock import Render
from woodshed.render import RenderSpec, render_clip

pytestmark = pytest.mark.needs_rubberband

OUT_RATE = 48_000

# A 6 s stereo click train, one click every 0.5 s starting at 0.25 s. Clicks
# are 4 samples wide at 0.9, so the position is unambiguous after a stretch
# and after a lossy encode (pre-echo stays far below 0.5 of the peak).
SPAN_START, SPAN_END, PRE_ROLL, XFADE_MS = 2.0, 4.0, 0.5, 10.0


def _have_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None


def _write_source(path: Path, rate: int) -> None:
    n = int(6.0 * rate)
    x = np.zeros((n, 2), dtype=np.float32)
    for k in range(12):
        i = int(round((0.25 + 0.5 * k) * rate))
        x[i : i + 4, :] = 0.9
    pcm = (x * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())


def _spec(codec: str, speed_pct: float, shift: int = 0) -> RenderSpec:
    return RenderSpec(
        blob_sha256="0" * 64, start_s=SPAN_START, end_s=SPAN_END, pre_roll_s=PRE_ROLL,
        crossfade_ms=XFADE_MS, pre_roll_every_pass=False, speed_pct=speed_pct,
        shift=shift, codec=codec, rubberband_version="test",
    )


def _decode(path: Path) -> np.ndarray:
    """ffmpeg -> 48 kHz stereo float32, shape (n, 2)."""
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path),
         "-f", "f32le", "-ar", str(OUT_RATE), "-ac", "2", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(out, dtype="<f4").reshape(-1, 2)


def _first_onset(x: np.ndarray) -> int:
    """First sample at or above half the global peak (mono mix of |L|,|R|)."""
    m = np.abs(x).max(axis=1)
    return int(np.argmax(m >= 0.5 * m.max()))


def _opus_pre_skip(path: Path) -> int:
    """The pre-skip field of the OpusHead packet (48 kHz samples)."""
    raw = path.read_bytes()
    i = raw.index(b"OpusHead")
    return int.from_bytes(raw[i + 10 : i + 12], "little")


@pytest.mark.skipif(not _have_ffmpeg(), reason="ffmpeg is not installed")
@pytest.mark.parametrize(
    ("src_rate", "speed_pct", "shift"),
    [(48_000, 100.0, 0), (48_000, 50.0, 0), (44_100, 62.5, -2)],
    ids=["48k-100", "48k-50", "44k1-62.5-shift-2"],
)
def test_opus_first_impulse_matches_flac_within_one_sample(tmp_path, src_rate, speed_pct, shift):
    src = tmp_path / "src.wav"
    _write_source(src, src_rate)

    flac = render_clip(_spec("flac", speed_pct, shift), src, tmp_path / "r.flac")
    opus = render_clip(_spec("opus", speed_pct, shift), src, tmp_path / "r.opus")

    fx, ox = _decode(flac), _decode(opus)
    f_on, o_on = _first_onset(fx), _first_onset(ox)
    clock = Render(
        start_s=SPAN_START, end_s=SPAN_END, pre_roll_s=PRE_ROLL,
        speed=speed_pct / 100.0, crossfade_ms=XFADE_MS,
    )
    loop_end_n = int(round(clock.loop_end * OUT_RATE))

    print(
        f"\n[opus-seam] src={src_rate} speed={speed_pct} shift={shift:+d} "
        f"pre_skip={_opus_pre_skip(opus)} first_impulse flac={f_on} opus={o_on} "
        f"offset={o_on - f_on} len flac={len(fx)} opus={len(ox)} loop_end={loop_end_n} "
        f"bytes flac={flac.stat().st_size} opus={opus.stat().st_size}"
    )

    assert abs(o_on - f_on) <= 1, (
        f"Opus first impulse at {o_on}, FLAC at {f_on}: offset {o_on - f_on} samples "
        f"(pre-skip {_opus_pre_skip(opus)}) -- the seam is NOT sample-exact"
    )
    assert len(ox) >= loop_end_n, f"decoded Opus has {len(ox)} samples < loop_end {loop_end_n}"
    assert len(fx) >= loop_end_n - 1  # 44.1k -> 48k rounding may cost a sample
