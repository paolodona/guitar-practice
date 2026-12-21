# `opus-probe` — does the browser keep an Opus render's loop seam sample-exact?

docs/09-web-multiuser.md §5.2 stores hosted renders as Opus and requires the native
sample-exact loop to survive. The one way a lossy codec breaks it is encoder pre-skip (312
samples) not being dropped by the decoder. `tests/test_opus_seam.py` proves ffmpeg drops it
(offset 0, length == `loop_end`). **This probe checks the browser's `decodeAudioData`**,
which cannot be done from a test run.

It decodes `impulse.opus` and `impulse.flac` (same content, rendered by the real
`render_clip`), finds the first click in each, reports the offset in samples and the decoded
lengths, measures the largest sample jump around 100 native loop wraps (the fixture is silent
at the seam, so any jump is the codec or the loop), and lets you listen to the Opus buffer
looping with `loop = true`, `loopStart`, `loopEnd`.

**Pass** = offset within ±1 sample, Opus length ≥ `loopEnd`, wrap jump < 0.01, and by ear no
click at the seam.

## Run it (PowerShell 5.1, from the repo root)

```powershell
uv run python tools\opus-probe\make_fixtures.py
# needs ffmpeg and rubberband on PATH (same as the render tests)

cd tools\opus-probe
uv run python -m http.server 8741 --bind 127.0.0.1
```

Leave that running, and in a second PowerShell window open the page in each browser:

```powershell
Start-Process "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" "http://127.0.0.1:8741/"
Start-Process "msedge.exe" "http://127.0.0.1:8741/"
```

(If Chrome lives under `${env:ProgramFiles(x86)}`, use that path.) In each browser press
**Run**, read the PASS/FAIL line, press **Play Opus loop** and listen for about 20 laps for a
click or tick at the wrap, then **Download results.json**.

Save the results as `tools\opus-probe\results\<yyyy-mm-dd>-chrome.json` and
`...-edge.json` (move them out of Downloads):

```powershell
Move-Item "$env:USERPROFILE\Downloads\results.json" "tools\opus-probe\results\$(Get-Date -Format yyyy-MM-dd)-chrome.json"
```

Note in the commit message (or here) whether you heard a click — the page cannot hear it.
Stop the server with Ctrl+C. `fixtures/` is generated and git-ignored.

## Not covered

**Safari and iPad cannot be tested from this machine.** Until someone runs this page on
them, the plan's fallback applies: where `canPlayType('audio/ogg; codecs=opus')` is empty
or the probe fails, ask for `codec=flac`. The JSON records `canPlayOpus` and the user agent
so a Safari run can be added under `results/` later.
