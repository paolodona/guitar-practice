# 10 — What is outstanding (written 2026-12-21, for a fresh session)

State when this was written: `practice.rambass.com` is live at commit `77688e0` (see
`GET /api/v1/health` for the running ref). Paolo's local library is migrated and verified
(32 songs, 54 sections, 177 rep lines match the server exactly). The full suite passes
(~2094 Python tests plus the node tests in `web/tests/`, run by `tests/test_web_lint.py`).
`docs/09-web-multiuser.md` is the design; `docs/deploy-practice.md` is the one-time setup.

## How to deploy (it works; do not do it by hand)

```powershell
./scripts/deploy-production.ps1
```

It refuses unpushed commits and uncommitted changes, **except** under `songs/`, `setlists/` and
`practice/` (Paolo's own data, kept out of the image by `.dockerignore`). It runs ruff and the
tests, pulls and rebuilds on the VPS over SSH, then waits for `/api/v1/health` to report the new
commit **and `ok: true`**. Do not pipe it through `Select-Object -First N`: that ends the
pipeline and kills the script mid-run (use `-Last`).

Never commit `songs/`, `setlists/` or `practice/reps.jsonl` edits: they are Paolo's data. Never
commit audio. Never `git add -A`; stage explicit paths. Commits end with the
`Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` line.

## Backups (2026-12-23)

The server writes a database snapshot a day; `scripts/pull-backup.ps1` copies them to the PC.
Still open: the snapshot does **not** hold the uploaded audio (`/data`), which relies on Hetzner
backups being switched on for the VPS. Nobody has checked that they are.

## Needs Paolo in a real browser (nothing here has been driven in a browser by Claude)

This is the least-covered area and the one that has already found three bugs (a temporal-dead-zone
crash on the song screen, render requests answered 429, an always-visible empty banner).

1. **Playback and renders.** Play a section at several speeds on the practice screen. The first play
   of a speed renders on the server (a wait); after that it is instant. Check the seam of a loop.
2. **Live sharing, two accounts.** Share a setlist by invite link with a second Google account:
   check add, remove and reorder reach the member with no re-sharing, and that removing a song
   shows "you are removing this for N people".
3. **Opus probe** (`tools/opus-probe/README.md`) in Chrome and Edge. Safari and iPad are untested.
   Hosted renders use Opus only where the probe proves the seam sample-exact, FLAC otherwise.
4. **The new Devices card** ("Move your local library here") and the server-side dashboard.
5. **GX-100 on real hardware** through the agent (`agent/`): the driver has only run against fakes.
6. `songs/no-farts-in-the-car` has **no audio file**. It cannot be added in the UI yet (see "Attach
   audio to an existing song" below); until then, delete and re-add the song with its file.
7. **The UX unification** (`docs/11-ux-review.md`, commit 3661aec): every screen at phone and laptop
   widths (especially 1366×768 on the practice screen), the song screen crossing 760 px (the
   waveform panel appears), dashboard drag-to-reorder and drag-to-create sections, dialog focus and
   Escape, the wizard's Back button hidden on step 1, double-click rename opening the edit form.

8. **The neck's four pages** (Notes, Scales, Triads, Finder; end of docs/09, 2026-12-27). Driven in
   headless Chromium with synthetic plucks, never with a real instrument, phone or loudspeaker. Try a
   real guitar and a real bass on a real phone (iOS Safari and Android Chrome): low strings, quiet
   unplugged playing, talk in the room, the spoken call, that the call itself is never taken for an
   answer, and that Finder writes down what was played.

## Decisions waiting on Paolo

- **Q7, what "default tempo" means** (docs/09 §10). Built as `tempo_pct`, "the band plays it at X % of
  the record", which scales each section's `target_speed` and so readiness. Alternative: the entry
  stores the **band's BPM** and the percentage is derived as band BPM ÷ the song's detected
  `tempo.bpm`. The record's tempo is detected already; the band's cannot be, it is a fact about the
  band. One function holds the interpretation (`domain.scaled_target_speed`).
- **Rename to `practice`** (Phase 7): only when Paolo says everything is stable. Order: module
  `practice.py` -> `readiness.py` first, then package `woodshed` -> `practice`, `hosted/` ->
  `practice/server/`, the CLI, `PracticeError`, the UI copy. Renaming the GitHub repo is his action.
- **Phase 6.4:** retire `server.py`, `web-local/` and the old capture code (the local app still runs
  via `woodshed serve` until then).
- The other open questions in docs/09 §10 (backups pulled to the PC, owner removal and keep-a-copy,
  account deletion against the append-only ledger, relay latency). Section templates are decided:
  no copying between users (2026-12-22).

## Small follow-ups (no decision needed)

- **Attach audio to an existing song.** `routers/songs.py` accepts audio only when a song is created,
  and its PATCH has no audio field, so a song with no recording shows only "No recording yet" (the
  "· Upload" half of docs/11 A was deferred for this). Needs: an owner-only upload route on the song
  (same blob store and `analyze_after_bind` path as create, and the same `hosted/access.py` checks),
  then an "Upload" link on that row and in the song screen's ⋯ menu.

- The dashboard's empty state (no setlists at all) shows no Devices link.
- `GET /auth/me` reports `capabilities.devices` only for a user with a live agent that has reported a
  device; the browser merges in "agent online" and Web MIDI itself.
- The song screen still carries old-409 handling and the practice banner should match on `song_id`
  (docs/09 §6.4).
- The agent's console script `practice-agent` is on PATH only after `uv sync`
  (`python -m practice_agent` works now).
- 1Password: add an optional "practice prod env" item backing up the VPS `.env`. The 1Password CLI
  (`op`) could not authorize here; `scripts/deploy.local` (git-ignored) holds the host and user, and
  SSH works through the 1Password SSH agent, which must be unlocked.
- **`gx100` repo** (`C:\Users\paolo\prj\gx100`, separate repo): its heavy dependencies moved into a
  `lab` extra and are **uncommitted**; its `uv.lock` is stale until `uv lock` is run there.
- Cloudflare, Google OAuth (consent screen "In production"), Nginx Proxy Manager and the 2 GB swapfile
  are done. The VPS `.env` holds the Google client secret and session secret and is never in git.

## Facts that are not obvious from the code

- **Tests that fail in a Claude cloud container (Linux) and are not about your change** (seen
  2026-12-27, before and after unrelated work): the tempo tests in `test_analyze.py` and
  `test_cli.py` (17; librosa/numba crashes there) and `test_midi.mjs` (that container's Node 22 has a
  read-only `navigator`). Now and then one test in `test_capture_runner.py` or a capture test in
  `test_server.py` fails, and passes when run again.
- **How the ear was measured** (`web/pitch.js`, numbers in docs/09): every note of a FluidR3 GM
  program (guitars 25 to 28 from D2 up, basses 32 to 35 from B0 up) rendered dry with fluidsynth, 1.4 s
  apart at 48 kHz, scaled to a peak of 0.15 or 0.015 with noise under it; speech from pocketsphinx's test
  recordings. Each is fed to `detect` and `NoteTracker` frame by frame, counting notes found, wrong
  ones, and how late. The scripts were scratch and are not kept. Measure again before changing the
  thresholds.
- **One uvicorn worker is load-bearing**: the live hub, job queue and rate limiters are in process.
- The render queue's per-user cap (4) is **per class**: waiting renders and speculative
  (warm/plan-ahead) ones are counted apart (`jobs.py`), so guesses cannot get a wanted render a 429.
- `test_mount_tdz.mjs` is the guard against "let read before its declaration" in `mount()`. It was
  blind to `song.js` until its lexer learned regex literals and templates nested inside `${}`; keep
  it honest when adding syntax.
- `/health` returns 200 with `ok: false` and `problems` when Rubber Band is missing or older than 3;
  production runs 3.3.0. The deploy script fails on it, the site stays up.
- Shell for anything written for Paolo: Windows PowerShell 5.1 (no `&&`, no ternary, no `??`).
  A native command's stderr becomes a terminating error under `$ErrorActionPreference = "Stop"`.
