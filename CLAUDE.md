# CLAUDE.md

Guidance for Claude Code working in this repository.

## What this repo is

A practice tool for musicians — guitar, bass, voice, anything with a recording
to learn from: slow a song down without changing its pitch, move it to the band's
key, loop a named section, and count the reps and the speed. It is a **hosted,
multi-user web app** at `practice.rambass.com` (FastAPI + SQLite on the Hetzner
VPS, Google sign-in), built for a band and the people around it, not for the
public. `docs/09-web-multiuser.md` is the design of the hosted app and is
authoritative where it and `docs/00-spec.md` differ. The original single-user
local app (`woodshed serve`, front end frozen in `web-local/`) still runs until
Phase 6.4 retires it. Still not a product — optimise for repeatability, not for
generality. The copy and code are **instrument-neutral**: say "Transpose", not
"Tuning", and never assume a guitar.

Read `docs/00-spec.md` before changing behaviour and `docs/03-audio-engine.md`
before touching anything that makes sound. The engine doc is not preference; it
is the part that is easy to get plausibly wrong and hard to notice.

The repo is `paolodona/guitar-practice`; **Woodshed** is the working name of the
tool itself and appears throughout the docs — change it in one pass if you want a
different one, it is load-bearing nowhere.

It is the third of three repos that work together: `gx100` (the sounds),
`rambass-live` (the backing tracks), this one (the practising). Cross-reference
by slug, never by copying content — the same rule the other two enforce.

## Shell

Windows + **PowerShell 5.1**. Any command written for me to run must be
PowerShell. No `&&`, no ternary, no `??`. Use `A; if ($?) { B }`.

## The invariants

**Section positions are in seconds, and that is deliberate.** `rambass-live`'s
rule is bars-never-seconds, and it is right there because a tempo can change. A
Woodshed section describes a position in an **immutable commercial recording**;
there is nothing for a bar number to protect. It is the same exception that repo
already grants to `lyrics.srt` and `practice/align.yaml`. Bars are *displayed*,
derived from `tempo.bpm` + `grid_offset_s`. Do not "fix" this.

**Sections overlap and nest; they are spans, not tiles.** "Full solo" and "solo,
first part, tapping" are both practice targets and the second lives inside the
first. Containment and lane assignment are **derived from the spans** — nothing
about the nesting is stored, so a dragged boundary cannot leave a stale parent
behind. Order and lanes are both `(start_s, -duration)`. Only an exact duplicate
span is refused. And **readiness is measured over covered song time**, each second
taking the `reached` of the longest section covering it — a length-weighted mean
over sections double-counts a subdivided solo, and "longest" rather than "best"
because playing the lick in isolation is not playing the solo.

**Two clocks, and mixing them up is silent.** *Source time* is seconds in the
original file (what `song.yaml` stores). *Playback time* is seconds in the
rendered, stretched section, where the pre-roll occupies the head. Two functions,
two names, converted at the boundary and nowhere else.

**Transpose is per song; the setlist only supplies a default — in three layers.**
A band in E♭ does not mean every record needs moving — some are already in E♭.
`effective = user override ?? entry.default_shift ?? derived`, where
`derived = pitch(setlist.tuning) - pitch(song.recording.tuning)` when both are set
and 0 otherwise. Both tunings are **optional**, so a singer's setlist with no
tuning still works and the shift is just a number. An explicit `0` is a value,
not "unset" (`setlist.resolve` tests `is None`). The `−`/`+` stepper (or `-`/`=`)
writes the **user's own override**, never the entry default; only the setlist's
owner edits entry defaults. Shown as a number, range-limited to ±6.

**The ledger is append-only, and five things are irreplaceable.** The ledger is
the `reps` table: SQLite triggers refuse `UPDATE` and `DELETE` on it, and a
retraction is an appended row, not a deletion. Every count on every screen is an
aggregate of it. What cannot be regenerated is: `reps`, the declarations (songs,
sections, setlists), the uploaded audio, `setlist_changes` and `fret_answers`. The nightly
snapshot covers the database, Hetzner backups cover the blobs. **Never store a
summary** (counts, readiness, "best speed") in any table or file — the moment a
count lives in two places they can disagree and nothing says which is right.
The local app's `practice/reps.jsonl` stays as the frozen archive of the
pre-hosted ledger and is what `migrate-local` reads.

**The database is the database.** Every screen is derived per request from
SQLite plus the content-addressed blob store. The server writes seven things:
deliberate declaration edits, one appended `reps` row per rep, one appended
`fret_answers` row per note found in the fretboard trainer, one appended
`setlist_changes` row per setlist edit, uploaded audio blobs (immutable, named by
their sha256), auth and session rows, and `cache/` files, which are always safe to
delete. Nothing derived is stored. If the UI and the database disagree, the
database is right and the UI has a bug. The YAML/JSONL repo format survives as the
**export format** (`GET /api/v1/export`): a backup you can read, not the live
store. (A raw capture recording is real, unrepeatable audio; capture now belongs
to the local device agent and is not a server feature in v1.)

**Access is derived per request and every denial is a 404.** One module,
`hosted/access.py`, answers "may this user read/write this?". A user reads a song
they own or that is live in a setlist they belong to; sections, reps and
per-user overrides are private to each user, always. A shared setlist is **live**:
the owner's add, remove and reorder reach every member with no re-sharing, and
every destructive edit must carry `confirm_affected` equal to the number of
people it affects or the server answers 409 `confirm` — never silently remove a
song from someone else's setlist.

**One thing is public: `/set.json`** (`hosted/routers/public_set.py`): the setlist named by
`PRACTICE_PUBLIC_SETLIST` (default `RambaSS`, "" for none), with its owner's shifts, for comparing
with rambass-live's `/set.json` (same shape, `rambass-set/1`). It names each field it sends; adding a
field there publishes it to anybody.

**Never resample to change speed or pitch.** That is `rambass-live`'s
`warp_samples` bug, and here the ratios are large enough that it drops the whole
record an octave. And **do not copy that repo's WSOLA conclusion into this one**:
its ratios are 0.81–1.21 on transient-led material, ours are 1.4–2.5 on a dense
mix, and WSOLA flutters there. Rubber Band, `--fine`, `--formant`. The reasoning
is in `docs/03-audio-engine.md` and it is measured, not preferred. Converting
the sample rate to 48 kHz for the Opus encoder keeps the duration and is **not** a
speed change; the trap is still `source[i * rate]`.

**Practice speeds are discrete, so the renders are.** A loop plays from a
pre-rendered, decoded `AudioBuffer` with a native sample-exact loop — never from
a real-time stretcher, which cannot put the seam in the same place twice. The
real-time engine is for dragging the slider; the cache is for practising. The
hosted server renders **only grid speeds** (multiples of 2.5 % in [25, 150]); any
other speed is a 422 and the browser stays on the real-time engine. Hosted renders
are Opus where the browser proves the seam sample-exact (`tools/opus-probe/`),
FLAC otherwise, and the cache is global per audio hash and safe to delete.

**Loudness matching is a playback-time gain, never a rendered one.** Sources
vary — a commercial rip, a Spotify download, a live loopback capture off a
mixer at whatever level it happened to land at (`snow`, 2026-09-22: -21.6
dBFS peak) — and Paolo does not want to ride the volume knob between songs.
`woodshed.loudness` measures each song's integrated loudness once
(`analyze_after_bind`, pure numpy, no optional dependency — see that
module's own docstring for why it is hand-rolled rather than another heavy
dependency), stored as a *declaration* (`song.yaml`'s `loudness`, same tier
as `tempo`). The gain that corrects it is *derived* (`server.py`'s
`loudness_gain_db`, same "computed at serve time, never stored" shape as
`shift`) and applied only in `web/player.js`'s two engines, at their
existing gain nodes. Hosted: `gain = loudness_gain_db(song) + (user gain_db ??
entry.default_gain_db ?? 0)`, clamped to ±24 dB. **Never bake it into
`audio/*.flac`, a blob or `cache/`** —
the same "recorded audio is bit-exact" instinct `capture_runner.py`'s own
monitor-vs-normalization note already states, extended from "never" to
"never, and not the render cache either."

**Gig readiness is a second number, and `gig.py` owns it** (2026-12-23). A
song is half **parts** (the section readiness above) and half **runs** —
completed `full_song` passes at the setlist's speed, out of
`setlists.runs_target` (default 20); a song with no sections is all runs. A
run counts clean or not: stopping halfway already logs nothing. **Freshness
never lowers the bar** (never played / never run through / no run in 3 weeks
are said beside it). The forecast is in minutes, from my last 4 weeks. All of
it is per user and replayed from the ledger; only the gig date and run target
are declarations, on the setlist.

**The metronome's beats are measured per section, and the click is never
rendered into audio.** The song's `tempo.bpm` is one number for a whole
recording and a commercial take is not one tempo — `tutti-in-fila` stores
116.04 while its own sections fit 116.09, 115.60, 116.59 and 117.42, so a
grid run out from the song's `t=0` reaches the solo about 0.8 s late.
`beatfit.py` fits each section on its own (numpy only, no librosa: its beat
tracker returns *one beat* on an 11-second drill), and the click is
scheduled live in the browser against beats stored in **source seconds** —
so a speed change costs one multiplication rather than a second cache entry,
and no `cache/` file can ever be contaminated with a click that cannot be
removed. That last part is `rambass-live/src/rambass/click.py`'s own opening
rule and it applies here unchanged. The measurements are in
`docs/03-audio-engine.md`; the count-in overlay #5 removed is a different
thing and stays removed.

**The tool never judges the playing.** No pitch detection, no "you played that
wrong". A pass is counted; whether it was *clean* is something a human confirms.
Inventing a measurement the tool cannot make is the failure mode `gx100/CLAUDE.md`
spends a page on and it applies here unchanged.

**One exception, and it is one page: "Learn the fretboard" (`#/fretboard`).** Paolo asked for it
(2026-12-26) and lifted two rules there and nowhere else: it listens for a pitch, and it is a
game (no badges, no streaks). `web/pitch.js` answers only *what pitch is sounding*; it cannot
hear which string made it, and the page must never claim to. Calls keep their **standard names
whatever the tuning**; a tuning moves only the sound played and listened for. `fretboard.py`
replays everything (usual times, lit, faded, stage) from `fret_answers`, an append-only ledger
under the same rules as `reps`. The app must not listen while it is itself calling a note.

**The neck has four pages** (2026-12-27), one row of tabs (`web/tools.js`): Notes (that trainer),
Scales, Triads and Finder. They are the only places that may assume a fretted instrument: a guitar,
or a bass with 4, 5 or 6 strings (`fretboard.INSTRUMENTS`, one setting for all four). Finder
(`#/finder`) also listens for a pitch, at Paolo's request, but only to write the note down: it never
says whether it was right.

## Layering

`library` / `manifest` / `sections` / `ladder` / `ledger` / `practice` / `server`
(the local app's server) need **pyyaml, numpy and pydantic and nothing else** —
three core dependencies, and
the word doing the work is *heavy*: no librosa, no audio device, no external binary
above the line below. **Pydantic is scoped to the parsing boundary.** `manifest.py`
and `setlist.py` import it, because schemas are Pydantic models in the module that
owns them (see Conventions) and the validators that matter — a bare-string or mapping
setlist entry, the shift range, `end_s > start_s` — are exactly what it does well.
`sections`, `ladder`, `ledger`, `clock`, `tuning` and `fretboard` import stdlib and numpy and
nothing else, so the hard maths stays provably pure whatever happens to the
dependency (`tests/test_layering.py` imports them with fastapi and sqlmodel
blocked). A **hosted layer** (`src/woodshed/hosted/`, which becomes
`practice/server/` in Phase 7) may import fastapi, sqlmodel, alembic, httpx and
pyjwt; it reaches the heavy modules only through **job subprocesses**, never in
the request path. **The server runs exactly one uvicorn worker, and that is
load-bearing**: the live hub, the job queue and the rate limiters live in
process. `analyze.py` (librosa), `render.py` (the rubberband binary),
`separate.py` (Demucs, guitar-only isolation — plan Phase 1.5, Group S), and
`gx100_sync.py` (mido/python-rtmidi, `woodshed gx100 sync` — reading real
patch names off the pedal, #3 N2 follow-up) are the only modules allowed a
heavy or external dependency, and nothing above that line may import them at
module top level. Use a `require_module()` helper so a missing extra prints
an install hint naming the installer that actually exists, not an
`ImportError` traceback.

**Installed is a different question from imported, and `demucs`,
`pyaudiowpatch` and `librosa` are the three cases where they part company.**
They were all made *core* dependencies for the same mechanical reason: `uv run --extra
dev pytest` re-syncs the environment to exactly the extras on that line, so a
package installed by `uv sync --extra <name>` was uninstalled again by the
next test run and the relevant screen kept asking for it. `demucs` moved
first (Paolo's call, 2026-09-12); `uv sync` now installs torch and that is
the accepted price. `pyaudiowpatch` followed the same reasoning
(2026-09-22) — it is Windows-only, which this repo already is. `librosa`
followed the same day, after "snow" was bound with `bpm: 0.0` because
`capture.py`'s own automatic `analyze_after_bind` call silently skips tempo
detection when librosa isn't installed — the same "install kept getting
wiped by the test re-sync" mechanism, just discovered on the tempo path
instead of the audio path. The layering rule above is unchanged:
`separate.py` is still the only module that may import `demucs`,
`capture.py` still the only one that may import `pyaudiowpatch`, `analyze.py`
still the only one that may import `librosa`, none of them ever at module
top level, and the pure modules still run on pyyaml, numpy and pydantic
alone. Everything else heavy stays an extra.

**Hosted amendment (2026-12-21):** `demucs` and `pyaudiowpatch` are no longer in
`dependencies`; they live in the PEP 735 group `local`, which `[tool.uv]
default-groups` (with `dev`) keeps installed on this machine across every
`uv run` — so the re-sync problem above stays fixed — while the Docker image
uses `uv sync --frozen --no-default-groups` and installs neither torch nor a
Windows-only wheel. `librosa` stays core. The server also depends on the
`agent/` workspace member (`practice-agent`) **only for `practice_agent.protocol`**
so the agent and the server share one set of message models.

`src/woodshed/` is **generic**: no song names, no artist names, no personal file
paths in code. Those live in `songs/`, `setlists/` and `config.yaml`.

## Conventions

* Python 3.12+, `uv` for env and running (`uv run woodshed ...`), `ruff` for lint.
* Schemas are Pydantic models in the module that owns them; YAML is the on-disk form.
* Slugs are lowercase-kebab, accents folded (`perche-no`, `sultans-of-swing`).
  **An apostrophe is a separator, not a deletion**: `Can't Stop` is `can-t-stop`.
  That is deliberate and settled — a slug is a permanent identity, because
  `practice/reps.jsonl` names it on every line and that file is never rewritten.
  Prettier slugs would cost exactly the one thing this repo promises not to do.
  Matching (the library scan) strips apostrophes instead of splitting on them —
  that is a matching concern, and it is not the same question.
* CLI errors raise a `WoodshedError` with a message that says what to do next;
  `main()` turns those into one line and exit code 2. Anything else is a
  traceback, which is a bug.
* One action table shared by mouse, keyboard, MIDI and the device agent. Never
  two. The agent only ever reports **raw** footswitch messages; the browser maps
  them to actions, so the agent never learns what a footswitch means.

## Git workflow

**Work directly on `main`.** Paolo is the only maintainer and the only user, so
there is no reason for feature branches or pull requests here — commit to `main`
and push. Don't create a branch unless explicitly asked to. Same rule as
`rambass-live`.

History note: the repo was created empty and the first push landed on
`claude/guitar-practice-tool-spec-8e7y5s`, which GitHub then made the default
branch. `main` was created from that history, so the two are identical up to the
commit that added this note. **GitHub's default branch is `main` as of
2026-09-06**, verified through the API.

The old branch still exists on the remote and can be deleted whenever Paolo
likes — checked the same day: nothing is unique to it (diffing it against `main`
shows no file only it has, and every doc on it is a subset of `main`'s), it is
just not an *ancestor* of `main`, because `main` re-landed that content as its
own root. Left in place rather than deleted here: it is an irreversible remote
action nobody asked for out loud, and it costs nothing to keep.

## Testing

`pytest`. The pure modules (`sections`, `ladder`, `ledger`, tuning maths,
snapping) run with no audio, no librosa, no ffmpeg, no browser — keep them that
way, and that is what makes test-first cheap.

Hosted tests live in `tests/hosted/` and use a **file-backed** SQLite engine
(separate connections, like production): the old shared in-memory connection
raced the worker threads intermittently. The agent's tests are in `agent/tests/`
and are collected by the same `pytest` run. Browser code is covered by the node
tests in `web/tests/` (run by `tests/test_web_lint.py`); nothing there drives a
real browser, so say what a change leaves unverified.

**Build new features test-first**, including when the change looks too small to
need one. A number that came from a measurement gets a test naming the
measurement. Verification done by hand belongs in `tests/`, not in a transcript.

## Don't

* Don't commit audio. `.gitignore` covers it; check before `git add -A`. These
  are commercial recordings I have a licence to listen to, not to publish. The
  hosted app extends this: **never serve audio to a user who cannot read the
  song** — every audio, render and peaks route goes through `hosted/access.py`.
  Audio is private per user and shared only by reference through a setlist
  (bound to a band beta, not a public service).
* Don't put a secret in `config.yaml` — it is tracked. Tokens go in
  `~/.woodshed/credentials.json`; the local device agent keeps its own in
  `%APPDATA%\practice-agent\credentials.json` with a user-only ACL. Server
  secrets (Google client secret, session secret) live only in the VPS `.env`,
  never in the repo or in `docker-compose.deploy.yml`.
* Don't build a Spotify audio path, a DRM-decrypting path, or a bundled
  downloader for a service whose terms forbid it. `capture.py` records an **audio
  device** and knows nothing about any service — that is the general answer, and
  what it is pointed at is a human's call. `docs/04-sources.md` has the reasoning.
* Don't send Program Changes to the GX-100 without an explicit toggle. Same
  instinct as that repo's edit-buffer-only rule: a practice tool should not
  silently change the pedal I am about to play a gig on. Hosted, that is **two
  keys**: the server-side per-device toggle (`agent_devices.send_program_changes`)
  **and** the agent's own local toggle (`practice-agent allow-pc`), set only on
  the machine the pedal is plugged into. A compromised or buggy server can never
  change a gig pedal on its own.
  Through the GX-100 Bridge (`web/bridge.js`, gx100 `docs/18`) the two keys are the
  pairing code pasted in this browser and the Bridge's own "allow patch changes" switch.
* Don't let the web app's capabilities lie: with no agent and no Web MIDI,
  device features are **hidden**, not shown disabled.

## Deploying

Read [docs/DEPLOYING.md](docs/DEPLOYING.md) before deploying. In short: push `main`, then `scripts/deploy.sh` (Linux/macOS) or `scripts/deploy-production.ps1` (Windows). Both run the tests (`scripts/gate.sh`) first. Pushing does not deploy. Do not skip the tests unless asked to.
