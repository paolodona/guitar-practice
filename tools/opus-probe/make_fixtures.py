r"""Make the fixture pair the browser probe decodes.

    uv run python tools\opus-probe\make_fixtures.py

Renders one synthetic click train through the REAL `woodshed.render.render_clip`
twice -- codec "flac" and codec "opus" -- so the probe tests what the server
would actually serve, not a hand-encoded lookalike. Writes, next to this file:

    fixtures/impulse.flac  fixtures/impulse.opus  fixtures/meta.json

`meta.json` carries the loop points from `woodshed.clock.Render` (the clock
arithmetic, not the file length -- that is the whole point) and the sample
index the first click is expected at. Source is 48 kHz, speed 100 %, so
nothing is resampled and the only difference between the two files is the codec.
The fixtures are generated, not committed (see .gitignore note in README).
"""

from __future__ import annotations

import json
import wave
from pathlib import Path

import numpy as np

from woodshed.clock import Render
from woodshed.render import RenderSpec, render_clip

RATE = 48_000
SPAN_START, SPAN_END, PRE_ROLL, XFADE_MS = 2.0, 4.0, 0.5, 10.0
SPEED_PCT = 100.0

here = Path(__file__).resolve().parent
out = here / "fixtures"
out.mkdir(exist_ok=True)

# 6 s stereo, a 4-sample click at 0.9 every 0.5 s starting at 0.25 s.
x = np.zeros((6 * RATE, 2), dtype=np.float32)
for k in range(12):
    i = int(round((0.25 + 0.5 * k) * RATE))
    x[i : i + 4, :] = 0.9
src = out / "source.wav"
with wave.open(str(src), "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(RATE)
    w.writeframes((x * 32767.0).astype("<i2").tobytes())

for codec in ("flac", "opus"):
    spec = RenderSpec(
        blob_sha256="0" * 64, start_s=SPAN_START, end_s=SPAN_END, pre_roll_s=PRE_ROLL,
        crossfade_ms=XFADE_MS, pre_roll_every_pass=False, speed_pct=SPEED_PCT,
        shift=0, codec=codec, rubberband_version="probe",
    )
    render_clip(spec, src, out / f"impulse.{codec}")

clock = Render(
    start_s=SPAN_START, end_s=SPAN_END, pre_roll_s=PRE_ROLL,
    speed=SPEED_PCT / 100.0, crossfade_ms=XFADE_MS,
)
meta = {
    "sampleRate": RATE,
    "loopStart": clock.loop_start,
    "loopEnd": clock.loop_end,
    "loopStartSamples": round(clock.loop_start * RATE),
    "loopEndSamples": round(clock.loop_end * RATE),
    # first click is source 1.75 s; the cut starts at 1.5 s -> 0.25 s in
    "expectedFirstImpulse": round(0.25 * RATE),
}
(out / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
src.unlink()
print(json.dumps(meta, indent=2))
