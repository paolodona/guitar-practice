# 09 — "practice": the hosted, multi-user web app

> **Status: DESIGN, 2026-12-21.** Decisions already taken by the owner are recorded as
> given and not reopened. Everything else here is a recommendation. Each one is made
> once, with its reason. Implementation starts with Phase 1 (§9).

The tool goes from one person on `127.0.0.1` to **practice.rambass.com**: anyone with a
Google account can sign in, upload their own recordings, practise them, and share setlists
with a band. It runs on the shared Hetzner VPS next to whatevernote and zibzib and copies
the discorso deployment (`discorso/docs/deploy.md`) piece for piece.

What stays exactly as it is: the practice view, the two engines, the ladder, overlapping
sections, readiness measured over covered song time, the two clocks, the metronome, and the
rule that the tool never judges the playing. **The audio engine doc (`03-audio-engine.md`)
still governs everything that makes sound.** This document only changes where things are
stored, who may see them, and where rendering happens.

---

## 1. Decisions already made (recorded, not reopened)

| # | decision |
|---|---|
| D1 | Product name **practice**, at `practice.rambass.com` |
| D2 | **SQLite** on a named Docker volume, with a nightly snapshot. Postgres only as a fallback |
| D3 | Render cache built **on demand**, with a **global LRU disk cap** |
| D4 | **Demucs / guitar-only separation is out of v1** |
| D5 | Sign-up is open to **any Google account** |
| D6 | Audio uploads are **private per user** and **deduplicated by content hash** |
| D7 | **No share-by-email.** Setlists are shared by **invite link**. The recipient signs in with Google and joins |
| D8 | Shared setlists are **live**. The owner's add, remove and reorder reach every member at once. Members can read the songs in any setlist they belong to |
| D9 | A destructive edit to a shared setlist needs a **confirmation that states how many people it affects**. Members see a **"changed" notice** |
| D10 | **Sections, the reps ledger and shift overrides are private** to each user |
| D11 | A setlist entry carries **default shift / tempo / loudness** for members. Each user can override them |
| D12 | **Instrument-neutral**: singers, bass, opera, not only guitar |

---

## 2. Invariants: what changes in CLAUDE.md, and how

CLAUDE.md is not edited by this document. Task **1.0** applies the edits below once the
owner approves them. Invariants not listed here stay **unchanged**: seconds not bars,
spans not tiles, two clocks, the metronome, never judging the playing, and one action table.

| invariant | change | proposed replacement text (short form) |
|---|---|---|
| **The repo is the database** | **Replaced** | **The database is the database.** Every screen is derived per request from SQLite plus the content-addressed blob store. The server writes six things: (1) deliberate declaration edits, (2) one appended `reps` row per rep, (3) one appended `setlist_changes` row per setlist edit, (4) uploaded audio blobs, which are immutable and named by their sha256, (5) auth/session rows, and (6) `cache/` files, which are always safe to delete. Nothing derived is stored. If the UI and the database disagree, the database is right. **The YAML/JSONL repo format survives as the export format** (`GET /api/v1/export`), so the repo shape becomes a backup you can read rather than the live store. |
| **The ledger is append-only and the only irreplaceable file** | **Amended** | The ledger is the `reps` table. SQLite triggers refuse `UPDATE` and `DELETE` on it. A retraction is still an appended row. What cannot be replaced is now four things: `reps`, declarations (songs, sections, setlists), uploaded audio, and `setlist_changes`. The nightly snapshot covers the database; Hetzner backups cover the blobs. **Never store a summary** (counts, readiness, "best speed") in any table. |
| **Transpose is per song; the setlist only supplies a default** | **Amended (three layers)** | `effective = user override ?? entry.default_shift ?? derived`. Here `derived = pitch(setlist.tuning) − pitch(song.recording_tuning)` when both are set, and 0 otherwise. Both tunings become **optional**, so a singer's setlist with no tuning still works and the shift is just a number. The range is still ±6. The `−`/`+` stepper writes the **user's override**, never the entry default. Only the owner edits entry defaults, from the setlist screen. |
| **Practice speeds are discrete** | **Strengthened** | The server renders **only grid speeds**: multiples of 2.5 % in [25, 150]. Any other speed gets a 422, and the browser stays on the real-time engine. Renders are stored as **Opus** (see §5.2). The sample-exact loop is still the requirement, and it is now measured for that codec. |
| **Never resample to change speed or pitch** | **Clarified** | Converting the sample rate to 48 kHz for the Opus encoder keeps the duration and is **not** a speed change. The trap is still `source[i * rate]`. |
| **Loudness matching is a playback-time gain** | **Extended** | `gain = loudness_gain_db(song) + (user gain_db ?? entry.default_gain_db ?? 0)`, clamped to ±24 dB, and applied only in `web/player.js`. It is never written into a blob or a render. |
| **Layering** | **Amended** | The pure modules (`sections`, `ladder`, `ledger` aggregation, `clock`, `tuning`) are unchanged and still need only stdlib and numpy. A new **hosted layer** (`woodshed/hosted/`, which becomes `practice/server/` in Phase 7) may import fastapi, sqlmodel, alembic, httpx and pyjwt. `analyze.py` (librosa) and `render.py` (rubberband, ffmpeg) are still the only heavy modules, and they run **in job subprocesses**, never in the request path. `demucs` and `pyaudiowpatch` leave the server's dependencies (§9, task 1.1). **The server runs one uvicorn worker. That is load-bearing**: the live hub, the job queue and the rate limiters live in process. |
| **Don't send Program Changes without an explicit toggle** | **Strengthened (two keys)** | A Program Change goes out only when **both** of these are on: the server-side per-device toggle (`agent_devices.send_program_changes`) **and** the agent's own local toggle, which is set only from the machine the pedal is plugged into (§6.5). A compromised or buggy server can never change a gig pedal on its own. |
| **Don't commit audio** | **Extended** | Also: **never serve audio to a user who cannot read the song** (§3.4). Every audio, render and peaks route goes through `access.can_read_song`. |
| `00-spec.md`: "not multi-user, not hosted, not authenticated" | **Reversed** | Hosted and multi-user. The posture of one player, hands busy, two metres from the screen still governs the practice view. |
| `src/` is generic | unchanged, and wider | No song or artist names, and no instrument assumptions in code paths or copy. Use "Transpose", not "Tuning", as the control's label. |

---

## 3. Data model (SQLite)

### 3.1 Storage layout on the volume

```
/data/practice.db            SQLite, WAL, foreign_keys=ON, busy_timeout=5000  (discorso's pragmas)
/data/blobs/ab/abcdef…        uploaded originals, named by sha256, never modified, original bytes
/data/cache/renders/xx/<key>.opus|.flac
/data/cache/proxy/<sha>.opus  whole-recording Opus for the real-time engine
/data/cache/peaks/<sha>.json
/data/cache/beats/<key>.json
/data/tmp/                    upload staging (same filesystem, so the final step is an atomic rename)
/backups/practice-YYYYMMDD.db.gz   (bind mount, discorso's backup.py, newest 14 kept)
```

Originals are stored **byte-for-byte as uploaded**. `songs.recording.sha256` from the local
repo is therefore the same key on the server, and every migrated section stays valid
(the hash is what guards a section's seconds).

### 3.2 Schema

SQLModel tables with Alembic migrations, as discorso does (`db/session.py` pattern; the
first revision is `0001_initial`). IDs are `uuid4().hex` TEXT unless noted. Timestamps are
ISO-8601 UTC TEXT.

```sql
-- identity -------------------------------------------------------------------
users(id PK, google_sub TEXT UNIQUE NOT NULL, email TEXT NOT NULL, display_name TEXT,
      settings_json TEXT NOT NULL DEFAULT '{}',   -- defaults{start_speed,ladder_step,reps_to_advance,
                                                  --  pre_roll_beats,auto_confirm}, midi_map{cc:action}, weights
      upload_quota_bytes INTEGER NOT NULL DEFAULT 1073741824,
      is_admin INTEGER NOT NULL DEFAULT 0, created_at, last_login_at, disabled_at)
oauth_states(state_hash PK, code_verifier, nonce, return_to TEXT, created_at, expires_at)
auth_sessions(id PK, user_id FK, kind TEXT CHECK(kind IN ('browser','agent','cli')), label,
      token_hash TEXT UNIQUE NOT NULL, created_at, last_seen_at, expires_at, revoked_at)
pairing_codes(code_hash PK, user_id FK, kind TEXT CHECK(kind IN ('agent','cli')),
      created_at, expires_at, used_at)

-- audio --------------------------------------------------------------------------
audio_blobs(sha256 PK, bytes INTEGER, ext TEXT, duration_s REAL, sample_rate INTEGER, channels INTEGER,
      analysis_state TEXT CHECK(analysis_state IN ('pending','done','failed')), analysis_error TEXT,
      measured_json TEXT,        -- {"loudness":{lufs,peak_dbfs}, "tempo":{bpm,grid_offset_s,confidence,source}}
      created_at)

-- declarations ---------------------------------------------------------------
songs(id PK, owner_id FK users, blob_sha256 FK audio_blobs NULL,   -- NULL = needs audio
      legacy_slug TEXT NULL,                                       -- migration idempotency key
      title, artist, album, recording_tuning TEXT NULL, spotify_id, source_note,
      tempo_bpm REAL DEFAULT 0, tempo_source TEXT, grid_offset_s REAL DEFAULT 0,
      time_signature TEXT DEFAULT '4/4', tempo_confidence REAL,
      loudness_lufs REAL DEFAULT 0, loudness_peak_dbfs REAL DEFAULT 0, loudness_source TEXT,
      created_at, updated_at, deleted_at,
      UNIQUE(owner_id, legacy_slug))
setlists(id PK, owner_id FK, name, tuning TEXT NULL, date TEXT NULL, venue, notes,
      version INTEGER NOT NULL DEFAULT 0,          -- bumped by every entry/metadata change
      created_at, updated_at, deleted_at)
setlist_members(setlist_id FK, user_id FK, role TEXT CHECK(role IN ('owner','member')),
      joined_at, via_invite_id NULL, last_seen_version INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(setlist_id, user_id))
setlist_entries(id PK, setlist_id FK, song_id FK, position INTEGER NOT NULL,
      default_shift INTEGER NULL CHECK(default_shift BETWEEN -6 AND 6),
      default_tempo_pct REAL NULL CHECK(default_tempo_pct BETWEEN 25 AND 150),
      default_gain_db REAL NULL CHECK(default_gain_db BETWEEN -24 AND 24),
      added_by FK, added_at, removed_at NULL)
  CREATE UNIQUE INDEX live_entry ON setlist_entries(setlist_id, song_id) WHERE removed_at IS NULL;
setlist_invites(id PK, setlist_id FK, token_hash UNIQUE, created_by FK, created_at,
      expires_at NULL, max_uses NULL, uses INTEGER NOT NULL DEFAULT 0, revoked_at NULL)
setlist_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, setlist_id FK, version INTEGER, actor_id FK,
      kind TEXT,   -- entry_added|entry_removed|reordered|defaults_changed|renamed|tuning_changed|
                   -- member_joined|member_left|member_removed|deleted
      payload_json TEXT, affected_members INTEGER, created_at)     -- append-only (triggers)

-- private per user ------------------------------------------------------------
sections(id PK, user_id FK, song_id FK, key TEXT NOT NULL,          -- key = today's section id
      name, start_s REAL, end_s REAL CHECK(end_s > start_s), snapped TEXT, target_speed REAL,
      start_speed REAL NULL, ladder_step REAL NULL, reps_to_advance INTEGER NULL, notes TEXT,
      counts_toward_readiness INTEGER DEFAULT 1, lead_in_beats INTEGER NULL,
      full_song INTEGER DEFAULT 0, created_at, updated_at,
      UNIQUE(user_id, song_id, key), UNIQUE(user_id, song_id, start_s, end_s))
user_song_settings(user_id, song_id, practice_json TEXT,   -- PracticeDefaults (start_speed, … crossfade)
      tempo_override_json TEXT NULL,                       -- a member's own bpm/grid_offset, if any
      PRIMARY KEY(user_id, song_id))
user_entry_overrides(user_id, setlist_id, song_id,        -- keyed by song, not entry: survives remove/re-add
      shift INTEGER NULL CHECK(shift BETWEEN -6 AND 6), tempo_pct REAL NULL, gain_db REAL NULL,
      updated_at, PRIMARY KEY(user_id, setlist_id, song_id))
cues(id PK, user_id, song_id, at_s REAL, driver TEXT, payload_json TEXT,   -- was song.yaml patch_changes
      UNIQUE(user_id, song_id, driver, at_s))
reps(id TEXT PK,                         -- client-generated uuid hex (idempotent POST and import)
      user_id FK, song_id FK, section_key TEXT,   -- a key, not an FK: deleting a section never orphans a row
      t TEXT, received_at TEXT, speed REAL, semitones INTEGER, pass INTEGER, clean INTEGER,
      loop_s REAL, setlist_id NULL, source TEXT, retracted INTEGER DEFAULT 0, retracts TEXT NULL)
  CREATE INDEX reps_by_song ON reps(user_id, song_id, section_key, t);

-- devices (Phase 5) ---------------------------------------------------------------
agent_devices(id PK, session_id FK auth_sessions, driver, device_id, name,
      send_program_changes INTEGER NOT NULL DEFAULT 0, patches_json TEXT, patches_synced_at,
      UNIQUE(session_id, driver, device_id))

-- derived (safe to drop) -------------------------------------------------------------
cache_entries(key PK, kind TEXT CHECK(kind IN ('render','proxy','peaks','beats')),
      blob_sha256 FK, rel_path TEXT, bytes INTEGER, created_at, last_access_at)
```

**Append-only enforcement.** Applied to `reps` and `setlist_changes`:

```sql
CREATE TABLE purge_grants(user_id TEXT PRIMARY KEY, granted_at TEXT);   -- empty in normal operation
CREATE TRIGGER reps_no_update BEFORE UPDATE ON reps
  BEGIN SELECT RAISE(ABORT, 'reps is append-only'); END;
CREATE TRIGGER reps_no_delete BEFORE DELETE ON reps
  WHEN NOT EXISTS (SELECT 1 FROM purge_grants WHERE user_id = OLD.user_id)
  BEGIN SELECT RAISE(ABORT, 'reps is append-only'); END;
```

The one exit is account deletion. `practice admin purge-user <id>` inserts a grant, deletes
that user's rows and removes the grant, all in one transaction. Nothing in the API can do it.

### 3.3 Rules the schema cannot express

* **A user's first view of a song creates their `full_song` section.** `GET /songs/{id}`
  inserts it if the user has no sections for the song. "Every song has something to
  practise" therefore holds for members too.
* **A section's `key` stays a string**, so imported reps keep matching it exactly. New
  sections get `uuid4().hex[:8]`, the same shape the local tool already writes (`1431dc68`).
* **Songs are soft-deleted.** `deleted_at` hides the song. A blob is garbage-collected 7
  days after the last non-deleted song stops referencing it. Reps are never touched.
* **An entry can only reference a song owned by the setlist owner.** Without this rule,
  access would be transitive: X's audio could reach strangers through a setlist X never
  joined (§3.4).
* **Uploads never trust a client hash.** The server hashes the bytes it receives. There is
  no "I already have sha X, skip the upload" shortcut, because it would let anyone who knows
  a hash fetch the audio.

### 3.4 Authorization: one module, one table

All checks live in `hosted/access.py`. They are pure functions of `(db, user, id)`, and
every router calls them. They are tested in one table-driven test (`tests/hosted/test_access.py`).

| resource / action | rule |
|---|---|
| song: read (metadata, audio, peaks, renders, beats) | `song.owner_id == me` **or** there is a live entry `e` with `e.song_id == song.id` in a non-deleted setlist where I am a member |
| song: edit declarations / replace audio / delete | owner only |
| blob bytes, `/renders/{key}` | readable if **any** song I can read references the blob in the key |
| sections, cues, user_song_settings | `user_id == me`, and I can currently read the song (write); reading my own rows is always allowed |
| reps: append | `user_id == me` and I can read the song; `section_key` must exist for me **or** be a key already in my ledger |
| reps: read | `user_id == me` only. Nobody else, owners included, ever sees another user's reps |
| setlist: read | member (owner included) |
| setlist: metadata, entries, order, defaults, invites, remove a member, delete | owner only |
| setlist: my overrides, leave, mark changes seen | any member |
| invite: preview / accept | any signed-in user holding a live token |
| agent WS / device toggles | the session's own user |

Any denial returns **404, not 403**, so a probe cannot tell whether a resource exists.

---

## 4. Server

### 4.1 Shape

FastAPI under uvicorn, **one worker**, served at `/api/v1`. The vanilla ES-module front end
in `web/` is served at `/` (still no bundler, still no framework). The routes are **sync
`def`** handlers running in FastAPI's threadpool, which is how discorso uses SQLModel. The
only async code is WebSockets.

```
src/woodshed/hosted/
  settings.py        pydantic-settings, PRACTICE_* env (DATA_DIR, PUBLIC_URL, GOOGLE_CLIENT_ID/SECRET,
                     RENDER_CACHE_GB, MAX_UPLOAD_MB, RENDER_WORKERS, BACKUP_DIR, GIT_REF)
  app.py             create_app(settings) -> FastAPI; lifespan starts jobs, hub, backup loop
  __main__.py        uvicorn.run(..., workers=1)
  db/models.py  db/session.py  db/migrations/
  auth/google.py     lifted from discorso (Family -> User; open sign-up only; return_to)
  auth/pairing.py    lifted from discorso (ALPHABET, CODE_LENGTH 8, PairLimiter), kind agent|cli
  auth/deps.py       current_user, current_session, require_same_origin
  access.py          §3.4
  domain.py          DB rows -> manifest.Song/Section/Setlist, ledger.Rep; effective_* resolution
  storage/blobs.py   streaming upload + sha256 + quota;   storage/cache.py  cache_entries + LRU
  jobs.py            render + analysis queues (§5)
  live.py            Hub: user_id -> sockets; publish(user_ids, msg)
  routers/ auth.py me.py songs.py sections.py reps.py setlists.py invites.py renders.py live.py agent.py
           export.py health.py
```

**The pure modules are reused unchanged.** `domain.py` is the only adapter. It builds a
`manifest.Song` whose `slug` is the song's id, builds `ledger.Rep` rows whose `song` is the
same id, and hands both to `practice.song_readiness`, `ledger.clean_by_speed`,
`ladder.starting_speed`, `sections.assign_lanes` and the rest. Three modules that currently
reach into a `Repo` need a small refactor, test-first, with their old signatures kept as
wrappers until Phase 6:

* `practice.next_up(repo, …)` gets a pure core, `next_up_from(songs: Mapping[str, Song], setlist, reps, cfg, *, is_next_gig, now)`.
* `render.render_section(repo, …)` gets a core, `render_clip(src: Path, dest: Path, spec: RenderSpec, codec)`.
* `beats.section_beats(repo, …)` gets a core, `fit_span(src: Path, start_s, end_s, …) -> dict`.

### 4.2 Auth (lifted from discorso, not reinvented)

* **Google OIDC authorization-code flow with PKCE, state and nonce.** The ID token is
  verified against Google's JWKS (`auth/google.py`, verbatim apart from the model names).
  Scope is `openid email profile`, for `display_name`. There is no allowlist and no family
  concept: an unknown `sub` creates a `users` row (D5).
* **An opaque session cookie**, `practice_session`: `HttpOnly; Secure; SameSite=Lax;
  Path=/`. Only its sha256 is stored. The expiry slides 30 days and is pushed at most once
  an hour (`SLIDE_EVERY`). `max_age` is 400 days, as in discorso.
* **`return_to`** is stored in `oauth_states`. It is accepted only if it matches
  `^/(?!/)[\w\-/]*$`, which in practice means `/join/<token>`. Anything else falls back to
  `/`. This is the only redirect parameter in the app.
* **CSRF.** `require_same_origin` rejects every non-GET request whose `Origin` header is
  present and is not `PUBLIC_URL` (this is the existing `_security_check` idea, kept). It
  also requires `Content-Type: application/json` or `multipart/form-data`. Together with
  SameSite=Lax that is enough here, and there are no tokens.
* **Agent and CLI tokens** come from the pairing flow (§6.2), are kept in `auth_sessions`
  with `kind` = `agent` or `cli`, and are sent as `Authorization: Bearer`. They are never
  cookies. A bearer session may call only the agent WS and the import endpoints.

### 4.3 Endpoints

The payload shapes copy today's `server.py` wherever possible, so the screens change little.
Song ids replace slugs in URLs.

```
GET    /api/v1/health                                 {ok, git_ref}
GET    /api/v1/auth/google/start?return_to=           302 to Google
GET    /api/v1/auth/google/callback                   sets cookie, 302 to return_to
GET    /api/v1/auth/me                                {signed_in, user{id,email,display_name}, capabilities}
POST   /api/v1/auth/logout
POST   /api/v1/auth/pair            {code,label,kind}  -> {token}     (bearer; PairLimiter)
POST   /api/v1/me/pairing-codes     {kind}             -> {code:"ABCD-EFGH", expires_at}
GET    /api/v1/me/devices   DELETE /api/v1/me/devices/{session_id}
GET    /api/v1/me/settings  PATCH /api/v1/me/settings
GET    /api/v1/me/storage                             {used_bytes, quota_bytes, songs}

GET    /api/v1/songs                                  mine + readable-via-setlist, flag owned
POST   /api/v1/songs                 multipart(file, title?, artist?, recording_tuning?) -> 201
POST   /api/v1/songs                 json (metadata only = needs audio)                    -> 201
POST   /api/v1/songs/{id}/audio      multipart: bind (owner). A song that has a recording: 409 has_audio
                                     (no replacing). Shorter than sections already marked: an overrun of
                                     up to 1 s is trimmed, more is 409 too_short
GET    /api/v1/songs/{id}?setlist=   today's `_song` payload, per user: my sections + lanes + ancestors,
                                     starting_speed_pct, clean_at_speed, readiness, shift{value,source},
                                     tempo_pct, gain_db, loudness_gain_db, audio_url, proxy_url, peaks_url
PATCH  /api/v1/songs/{id}            owner: title/artist/album/recording_tuning/tempo/loudness
DELETE /api/v1/songs/{id}            owner; confirm protocol if in a shared setlist
PATCH  /api/v1/songs/{id}/my-settings          practice defaults, tempo override
PUT    /api/v1/songs/{id}/sections/{key}       create/update (sections.validate over my spans)
DELETE /api/v1/songs/{id}/sections/{key}       manifest.ensure_deletable
PUT    /api/v1/songs/{id}/cues                 replace my cue list
GET    /api/v1/songs/{id}/audio?v=<sha8>       original, Range, immutable
GET    /api/v1/songs/{id}/proxy?v=<sha8>       whole-recording Opus (real-time engine), Range, immutable
GET    /api/v1/songs/{id}/peaks?v=<sha8>
GET    /api/v1/songs/{id}/sections/{key}/beats
GET    /api/v1/songs/{id}/sections/{key}/render?speed=&shift=&codec=opus|flac[&warm=1]
                                     200 {url, key} | 202 {state:"queued"|"rendering", ahead:n} | 422 off-grid
GET    /api/v1/renders/{key}.{opus|flac}        Range, Cache-Control: private, max-age=31536000, immutable
GET    /api/v1/songs/{id}/progress?weeks=
POST   /api/v1/reps                             one rep (id from client; duplicate id = 200 no-op)

GET    /api/v1/setlists                         {id,name,role,owner,member_count,unseen_changes}
POST   /api/v1/setlists
GET    /api/v1/setlists/{id}                    dashboard payload, per-user readiness, version
PATCH  /api/v1/setlists/{id}                    owner; tuning change = confirm protocol
DELETE /api/v1/setlists/{id}                    owner; confirm protocol
POST   /api/v1/setlists/{id}/entries            owner {song_id, position?, default_*?, expected_version}
PATCH  /api/v1/setlists/{id}/entries/{eid}      owner defaults; confirm protocol
DELETE /api/v1/setlists/{id}/entries/{eid}      owner; confirm protocol
PUT    /api/v1/setlists/{id}/order              owner {entry_ids, expected_version}
PUT    /api/v1/setlists/{id}/my-overrides/{song_id}   any member {shift?, tempo_pct?, gain_db?} (null clears)
GET    /api/v1/setlists/{id}/changes?since_version=
POST   /api/v1/setlists/{id}/seen               {version}
GET    /api/v1/setlists/{id}/members   DELETE /api/v1/setlists/{id}/members/{uid}   (owner, or self = leave)
POST   /api/v1/setlists/{id}/invites            owner {expires_days?=14, max_uses?} -> {url}  (token shown once)
GET    /api/v1/setlists/{id}/invites   DELETE /api/v1/setlists/{id}/invites/{iid}   (revoke)
GET    /api/v1/invites/{token}                  signed in: {setlist name, owner display_name, songs, members}
POST   /api/v1/invites/{token}/accept           -> {setlist_id}
WS     /api/v1/live                             browser: setlist events, agent relay (§6.4)
WS     /api/v1/agent                            agent (bearer) (§6.4)
POST   /api/v1/import/song  POST /api/v1/import/reps   (cli bearer; migrate-local, §8)
GET    /api/v1/export                           zip in the repo layout: songs/*/song.yaml, setlists/*.yaml,
                                                practice/reps.jsonl (my data only; no audio)
```

Every owner mutation of a setlist takes `expected_version`. If the version is stale, the
server returns 409 `{"error":"stale","version":n}`, so two open tabs can never silently undo
each other.

---

## 5. Render cache and job queue

### 5.1 The 800 MB problem, measured

On disk today: 217 render files, **2.52 GB** across 31 songs whose originals total about
0.47 GB. `tutti-in-fila` alone is 804 MB: a 5.5 MB MP3 cut into 6 sections × up to 19 rungs ×
2 shifts. A FLAC render runs at about **880 kbps** (`full-solo@100x`: 9.7 MB for roughly 88 s),
and slow rungs are long (`full-solo@31x`: 30 MB). Renders at off-grid speeds (31–34 %, …)
account for only 0.14 GB of it. **The bitrate is the lever, not the rung count.**

**Decision:**

1. **Renders are stored as Opus, 160 kbps VBR, stereo, 48 kHz, in an Ogg container.** That
   is about 20 KB/s, roughly **5.5× smaller** than FLAC. For this library the cache would
   shrink from 2.5 GB to about 0.46 GB, the same size as the originals. The quality cost is
   inaudible next to the stretcher's own artifacts at 40–70 %
   (`03-audio-engine.md`, "What good enough sounds like").
2. **Why the seam survives a lossy codec**, checked against the "sample-exact loop" rule:
   * The loop points come from the **clock arithmetic**, not from the file length. This
     holds today: `renderClock()` in `player.js` computes `loopEnd = total − crossfade`. So
     encoder padding at the **tail** is never played.
   * The 10 ms crossfade is **baked before encoding**. The seam is two PCM regions that were
     already blended, so the codec only adds its usual noise floor to each side and never
     creates a discontinuity.
   * What can break is the **head**. If a decoder fails to drop Opus's pre-skip (312
     samples, 6.5 ms), every position moves by that amount. Chrome and Firefox honour
     pre-skip in `decodeAudioData`. This is **measured, not assumed**: task 4.1 adds
     `tools/opus-probe/`, a page that decodes a rendered impulse train in a real
     `AudioContext` and reports the offset of the first impulse, which must be 0 ± 1 sample,
     plus the largest sample-to-sample jump across 100 native loop wraps. This follows the
     `rb-probe` precedent.
   * **Fallback:** `codec=flac` is kept and cached under its own key. The browser asks for
     FLAC when `canPlayType('audio/ogg; codecs=opus')` is empty, or when the probe has
     failed on that browser (some Safari versions).
   * **Not AAC.** Browsers handle the MP4 edit-list (gapless) metadata inconsistently.
     **Not MP3**, for the encoder-delay reason `03` already gives.
3. **Only grid speeds are rendered.** These are multiples of 2.5 % in [25, 150], which
   covers 5 % and 2.5 % ladders and deliberate above-tempo practice. Shifts must be integers
   in [−6, 6]. Anything else gets a 422, and `HybridEngine` stays on the real-time engine
   (that path already exists). This bounds the key space and ends one-render-per-slider-pixel.
4. **Still lazy and per rung.** Nothing is rendered at upload or when someone joins a setlist.
   What does get rendered: the **starting rung** when the practice screen opens (`warm=1`,
   the behaviour from commit ea8136f), the **requested rung** on a cache miss, and **the next
   rung up** as a background guess (`render.plan_ahead`, unchanged).
5. **No whole-song master renders.** Rendering the whole song once per speed and shift, then
   slicing it, was considered and rejected. The first loop of a 10 s drill would wait on a
   4-minute stretch (30–60 s on a shared vCPU, against 2–5 s for the section), and the
   client would download about 10 MB to loop 10 s. Sections are private, so cross-user hits
   come mostly from `full_song` sections and shared recordings anyway.

### 5.2 The key

Today the key is `<section>@<speed>x<shift>st-<fp>.flac`, and the fingerprint is what makes
a stale loop impossible (`render.py`). The hosted key is **content-addressed, with no user,
song or section ids**, so two users whose spans happen to match share a file:

```
key = sha256( blob_sha256 | start_s:.6f | end_s:.6f | pre_roll_s:.6f | crossfade_ms:.3f
              | pre_roll_every_pass | speed_pct:g | shift:+d | codec | RENDERER_VERSION
              | rubberband_version )[:32]
```

This is the requested "audio-hash + speed + shift" key, plus the span fields. The span has to
be there, because pre-roll and crossfade are baked into the file. Leaving it out would bring
back the silent stale loop that `render.py`'s docstring exists to prevent. `RENDERER_VERSION`
goes to **3**, because the codec and the server's rubberband build both change the output.

### 5.3 Queue and workers

The VPS has **4 GB of RAM shared with whatevernote and zibzib** (`discorso/docs/deploy.md`).
Its disk size is not recorded (Q3). From that:

* **One render worker**, which is today's `render_runner.RenderRunner`, reused. It runs one
  rubberband at a time, for the reason measured on 2026-09-11 (six concurrent renders each
  took six times as long). `PRACTICE_RENDER_WORKERS` defaults to 1.
* **One analysis worker.** Each analysis job (peaks, loudness, librosa tempo, beat fit) runs
  as a **subprocess** (`python -m woodshed.hosted.jobs analyze <sha>`), so librosa's few
  hundred MB go back to the OS when it exits. It never runs in the uvicorn process.
* Every subprocess is launched with `nice -n 10`, so web requests and the two neighbour apps
  stay responsive. The container gets `mem_limit: 1536m`.
* **Priorities** (lower runs first, FIFO within a tier):
  * 0: someone is waiting (202 poll)
  * 1: warm (the practice screen is open)
  * 2: plan-ahead
  * 3: backfill (re-analysis)
* **Fairness:** at most 4 queued jobs per user. Beyond that the server returns 429 with
  `Retry-After: 5`.
* **Dedup:** the queue key is the cache key, so ten members warming the same `full_song` rung
  start one job.
* **Restart:** the queue is in memory, since it only holds derived work. A client re-polls
  and re-queues. Analysis is the exception: on startup every blob still marked
  `analysis_state='pending'` is re-enqueued.
* A finished render publishes `{"type":"render_ready","key"}` on the live hub. The client
  still polls every 1 s as a fallback.

### 5.4 LRU, quota, headers

* `cache_entries` is the index. A served render bumps `last_access_at`, at most once per hour
  per key, so a read is not a write.
* **Eviction** runs after every job and once an hour. It deletes in `last_access_at` order
  until the total is at or under `PRACTICE_RENDER_CACHE_GB` (default **6**). It never evicts
  the file just made (today's `keep=` rule), and never anything accessed in the last 10
  minutes. The file is deleted first, then its row.
* **Reconcile at startup:** files without a row are deleted, and rows without a file are
  deleted. Proxies, peaks and beats sit under the same cap, as `kind` values of the same
  table.
* **Upload quota per user**, default 1 GB. It is the sum of distinct blobs referenced by that
  user's own songs, so dedup saves disk but not quota (otherwise usage would leak who else
  owns a recording). A single file is capped at **95 MB**, because Cloudflare's free plan
  refuses request bodies over 100 MB. Set NPM's `client_max_body_size 100m`.
* **Headers:** `/renders/{key}` and every `?v=<sha8>` audio, proxy or peaks URL are sent with
  `Cache-Control: private, max-age=31536000, immutable` and support Range. `private` keeps
  Cloudflare's edge from caching another user's audio. Every JSON response is `no-store`.
* **Loudness stays a playback gain.** `loudness_gain_db` and the entry/user `gain_db` reach
  `player.js` in the song payload and are applied at the two existing gain nodes. A blob, a
  proxy or a render is never normalised. That is why one cached render can serve every member
  at whatever gain each of them has chosen.

---

## 6. Local device agent

### 6.1 Why it exists

The server is in a data centre and the pedal is on the floor. The agent is a small local
app. It opens an **outbound** WebSocket to the server, so the home network needs no port
forwarding, and it talks to local hardware through **drivers**. **Web MIDI stays as the
zero-install fallback** (Chrome or Edge, footswitches and Program Change only), and the code
in today's `web/midi.js` and `web/gx100.js` keeps that path working.

### 6.2 Pairing

This reuses discorso's `auth/pairing.py` as is:

1. In Settings → Devices → "Pair a device", the browser calls `POST /me/pairing-codes
   {kind:"agent"}` and shows `ABCD-EFGH`. The code is single-use and lasts 10 minutes. The
   alphabet has no 0/O/1/I/L.
2. On the PC: `practice-agent pair ABCD-EFGH`. The agent calls `POST /auth/pair`, gets a
   long-lived bearer token (365-day sliding expiry, `DEVICE_DAYS`) and writes it to
   `%APPDATA%\practice-agent\credentials.json`.
3. `PairLimiter` allows 5 wrong tries per client and 20 overall per 10 minutes.
4. Revoking the device in Settings revokes the session, and the server closes the WebSocket
   with code 4003.

### 6.3 Driver interface

The agent lives in the same repo, under `agent/`. It is a uv workspace member called
`practice-agent`. Its core dependencies are pydantic, websockets and httpx. Hardware
dependencies are extras (`[gx100]` = mido, python-rtmidi, gx100lab; `[capture]` =
pyaudiowpatch on win32). The server depends on the agent core **only for
`practice_agent.protocol`**, so both sides share one set of pydantic message models and
cannot drift apart.

```python
class DeviceInfo(BaseModel):
    device_id: str; driver: str; name: str
    capabilities: set[Literal["patches", "footswitch", "capture"]]

class Patch(BaseModel):
    id: str            # driver-native, e.g. "U01-1"
    name: str
    index: int | None  # Program Change number when one exists

class Driver(Protocol):                       # entry point group: "practice_agent.drivers"
    name: ClassVar[str]; version: ClassVar[str]
    def discover(self) -> list[DeviceInfo]: ...
    def open(self, device_id: str, emit: Callable[[InputEvent], None]) -> "Device": ...

class Device(Protocol):
    info: DeviceInfo
    def list_patches(self) -> list[Patch]: ...                        # local cache; never touches hardware
    def sync_patches(self, progress: Callable[[int, int], None]) -> list[Patch]: ...  # explicit, slow, hardware
    def select_patch(self, patch_id: str) -> None: ...                # only called after BOTH toggles pass
    def close(self) -> None: ...

class CaptureDevice(Protocol):                # capability "capture"; Phase 5b
    def start(self, path: Path) -> None: ...
    def stop(self) -> CaptureResult: ...      # the agent uploads segments via POST /songs, never over the WS
```

**The gx100 driver** (`agent/src/practice_agent/drivers/gx100.py`) reuses the hardware-verified
protocol from the `gx100` repo (§7). It sends a bare Program Change 0–127 only, never CC#0 or
CC#32. It finds the port by name, with the playing port preferred over `DAW CTRL`, and logs
the port it chose (`05-foot-control.md`). `sync_patches` is today's `sync_patch_names`. It
runs only when a person clicks "Read names from pedal" and confirms a dialog saying the pedal
will step through 128 memories. It always restores the patch it started on. **Tonex and
Cortex** come later as further entry points, and nothing else changes for them. Every driver
ships with a `FakeDriver` for tests.

### 6.4 Protocol (v1)

Messages are JSON, one object per frame, and every one carries `"type"`. Requests carry
`"req_id"` and get exactly one `result`. Both sides send a heartbeat `ping` every 20 s,
which also keeps Cloudflare's 100 s idle timeout from closing the socket.

**Agent ↔ server** (`WS /api/v1/agent`, `Authorization: Bearer <token>`):

| dir | type | body |
|---|---|---|
| A→S | `hello` | `{protocol:1, agent_version, os, drivers:[{name,version}]}`. A protocol mismatch closes with code 4001 "update the agent" |
| S→A | `welcome` | `{session_id, display_name}` |
| A→S | `devices` | `{devices:[DeviceInfo + {pc_allowed_locally: bool}]}`, sent on connect and on hot-plug |
| A→S | `input` | `{device_id, kind:"cc"\|"pc"\|"note", channel, number, value, at_ms}`. **Raw**, never an action |
| A→S | `patch_current` | `{device_id, patch_id}` |
| S→A | `list_patches` | `{req_id, device_id}` |
| S→A | `sync_patches` | `{req_id, device_id}`. The agent streams `progress {req_id, done, total}` |
| S→A | `select_patch` | `{req_id, device_id, patch_id}` |
| A→S | `result` | `{req_id, ok, data?, error?:{code, message}}`. Codes: `pc_disabled_locally`, `no_device`, `timeout`, `driver_error` |
| both | `ping` / `pong` | `{}` |

**Browser ↔ server** (`WS /api/v1/live`, session cookie, Origin checked):

| dir | type | body |
|---|---|---|
| S→B | `agent` | `{online, devices:[…, send_program_changes]}`, sent on connect and whenever it changes |
| B→S | `claim_input` | `{}`, sent when the practice or song screen mounts or gains focus |
| S→B | `input` | relayed **only to the socket that claimed it last**, so two open tabs never both act on one press |
| S→B | `patch_current` | relayed to all of the user's sockets |
| B→S | `agent_cmd` | `{req_id, device_id, op:"list_patches"\|"sync_patches"\|"select_patch", args}` |
| S→B | `agent_result` / `agent_progress` | relayed |
| S→B | `setlist_changed` | `{setlist_id, version, kind, actor_display_name, summary, song_id}`; `song_id` is the song the change concerns (`entry_added`, `entry_removed`, `defaults_changed`), else `null` |
| S→B | `render_ready` | `{key}` |

**One action table, still.** The browser maps a raw `input` to an action using the user's
`settings.midi_map`, in the same `actions.js` table that the keyboard and Web MIDI use (the
same 6 actions, CC ≥ 64 counts as a press, 150 ms debounce). The agent never learns what a
footswitch means. When an agent device with `footswitch` is online, the browser does not
open Web MIDI input, so one press cannot arrive twice.

**Latency.** A press now travels pedal → agent → Hetzner → browser, about two round trips,
or 40–100 ms from Italy. That is fine for actions that take effect at the next loop boundary
anyway. If it ever feels slow, the fix is a loopback channel from the agent straight to the
page, and the protocol above would not change (Q11).

### 6.5 The Program Change rule, with two keys

A `select_patch` reaches the pedal only if **both** of these hold:

1. The server-side toggle `agent_devices.send_program_changes`, set in Settings, default off.
   The server refuses `agent_cmd select_patch` itself when it is off.
2. The agent's **local** toggle, `practice-agent allow-pc gx100 on`, stored in the agent's
   own config, default off. The driver answers `pc_disabled_locally` when it is off, and
   `devices` reports it so the UI can say which key is missing.

### 6.6 UI gating

`GET /auth/me` reports `capabilities.devices`, which is the agent's online status plus the
Web MIDI permission state. **With no agent and no Web MIDI, device features are hidden** (the
foot legend, the patch lane, "Read names from pedal"), not shown disabled. The patch lane
appears only when some device reports `patches`. Capture appears only when some device
reports `capture`, so it is hidden for everyone in v1.

---

## 7. Splitting shared intelligence across the three repos

`docs/08-unification.md` is a proposal and is treated as one. The full document it points to,
`rambass-live/docs/unification.md`, **does not exist in that repo today** (checked
2026-12-21). **Recommendation: no new shared package across the three repos in v1, with one
exception.**

| what | where it lives | how it is shared |
|---|---|---|
| GX-100 wire protocol (PC identity, SysEx name read, port choice) | **`gx100`** (`gx100lab.device.midi` / `sysex`), which is where it was verified on hardware | **The one exception.** The agent's `[gx100]` extra depends on `gx100lab` from git. **Prerequisite in `gx100`:** move its heavy dependencies (scipy, librosa, pandas, matplotlib, soundfile, pyloudnorm, fastapi, uvicorn) into a `[lab]` extra, so the core package is mido, python-rtmidi, pydantic, pyyaml and typer. `woodshed/gx100_sync.py` then retires, which removes one duplicated protocol slice. Needs the owner's OK to touch `gx100` (Q14) |
| Pure practice maths (sections, ladder, clock, tuning, readiness) | **this repo** | Not shared. No other repo needs it |
| Backing tracks | **`rambass-live`** | **Through the API, not code.** A track becomes an ordinary upload (`POST /api/v1/songs`) into a band setlist. A small `rambass practice push <song>` in rambass-live is a later, optional nicety |
| Song identity across repos | each repo | Here, songs get server ids, so cross-repo identity becomes `legacy_slug` plus `sha256`. Do not build a shared registry for v1 |
| `web/tokens.css` | this repo | Copied with attribution if wanted. No package needed |
| Existing copy-with-attribution lifts (`parse_byte_range`, `slugify`, `locate_tool`) | unchanged | They stay copies. Discorso's auth and pairing modules are lifted the same way, with a header naming the source file and commit |

The reason: one maintainer, three repos, and the cost that matters is drift in **facts**
(the PC map was wrong because of copied knowledge), not duplicated lines. The GX-100 protocol
is the only shared fact the hosted app relies on, so it is the only thing worth a real
dependency.

---

## 8. Migration from the file repo

`woodshed migrate-local --server https://practice.rambass.com` is a one-off. It is idempotent
and runs from the PC.

1. **Auth.** The CLI asks for a pairing code (`kind:"cli"`) made in Settings and holds the
   token in memory only.
2. **Songs.** For each `songs/<slug>/song.yaml`: upload the audio (the server hashes it; if
   the hash differs from the YAML's `sha256`, stop and name the song). Then call
   `POST /import/song` with the declarations, `legacy_slug=slug`, sections with **their
   original ids as `key`**, `patch_changes` converted to `cues(driver="gx100")`, and the
   song's `practice:` block converted to `user_song_settings`. The call upserts on
   `(owner, legacy_slug)`.
3. **Setlists.** Entries in order. Today's `shift:` becomes `default_shift`. That was the
   owner's own choice, so for the owner it is the effective value as well.
4. **Reps.** `practice/reps.jsonl` goes through `POST /import/reps` in batches of 1000, with
   the **original ids**, so `INSERT OR IGNORE` makes a re-run harmless and retractions keep
   their `retracts` targets. A rep whose slug matches no migrated song gets a **tombstone
   song**: owned by the user, `deleted_at` set, no blob, `legacy_slug` set. **No line is
   dropped.**
5. **Not migrated:** `cache/` (re-rendered on demand), `capture/` (resolve it locally first;
   the command refuses if any session is unresolved), and `config/gx100.yaml` (the agent
   re-syncs it, or the user pastes it into Settings → Devices).
6. **Verify:** `migrate-local --verify` computes, locally with `practice.py` over the files,
   each song's readiness ratio and each section's `ledger.totals`, then compares them with
   the server's `/songs/{id}` and `/progress` payloads. **They must be equal**, to within
   1e-9 for the ratios and exactly for the counts. The import line count must equal the
   JSONL line count.
7. **Round trip:** `GET /export` followed by a local diff against the repo must show only the
   known, documented differences (comments stripped, `patch_changes` moved into cues). This
   is a test in its own right (task 6.3).

---

## 9. Phased implementation plan

Conventions for every task:
* **Test first.** Write the listed test, see it fail, implement, see it pass.
* The gate is `uv run --extra dev pytest`. After task 1.1 it is `uv run pytest`.
* Hosted tests live in `tests/hosted/`. They use an in-memory SQLite (`StaticPool`), a fake
  Google key resolver (the `GoogleOidc(keys=…)` injection, as discorso's tests do) and a
  `login(client, user)` fixture that inserts a session row directly.
* **The pure-module tests must still pass without fastapi installed.** `tests/test_layering.py`
  (task 1.1) imports `sections`, `ladder`, `ledger`, `clock` and `tuning` in a subprocess
  with `sys.modules` blocking `fastapi`, `sqlmodel` and `httpx`.
* "**Haiku**" marks tasks mechanical enough for a Haiku-class agent. Everything else is
  sized for Sonnet: one session, under about 400 changed lines.
* The old `server.py` keeps working until Phase 6. Nothing in Phases 1–5 breaks
  `woodshed serve`.

### Phase 1: auth and storage skeleton

**1.0 Amend CLAUDE.md** (owner approval first). Files: `CLAUDE.md`, plus pointers in
`docs/00-spec.md` and `docs/01-architecture.md`. Apply §2's table. Acceptance: every
invariant that §2 marks amended or replaced has new text, and the rest are untouched. **Haiku.**

**1.1 Dependencies and layering guard.**
* Files: `pyproject.toml`, `uv.lock`, `tests/test_layering.py`.
* Changes:
  * Add fastapi, uvicorn[standard], sqlmodel, alembic, httpx, pyjwt[crypto],
    python-multipart and pydantic-settings to `dependencies`.
  * Move `demucs` and `pyaudiowpatch; sys_platform=='win32'` into a PEP 735 dependency group
    `local`, and `pytest` and `ruff` into a group `dev`. Set
    `[tool.uv] default-groups = ["dev", "local"]`. That keeps the local machine whole across
    every `uv run` (fixing the re-sync problem that put them in core in the first place),
    while Docker uses `uv sync --frozen --no-default-groups`.
  * Keep the empty extras for old command lines.
* Test first: `test_layering.py` (above), and `test_packaging.py` extended so `demucs` is not
  in `project.dependencies`.
* Acceptance: the whole suite passes, and `uv sync --no-default-groups` installs no torch.

**1.2 Settings, app factory, health.**
* Files: `hosted/settings.py`, `hosted/app.py`, `hosted/__main__.py`, `routers/health.py`,
  and a `practice-server` script entry.
* Test first: `test_health.py`. `GET /api/v1/health` returns `{ok:true, git_ref}` from
  `PRACTICE_GIT_REF`. Settings refuse to start with `PUBLIC_URL` unset when
  `PRACTICE_ENV=production`.
* Acceptance: `uv run practice-server` serves health on :8000, and `__main__` passes `workers=1`.

**1.3 Database, migrations, append-only triggers.**
* Files: `hosted/db/models.py` (every table in §3.2, including Phase 5's, so 0001 is
  complete), `hosted/db/session.py` (discorso's pragmas and `migrate()`), and
  `hosted/db/migrations/{env.py,versions/0001_initial.py}` with the triggers and partial
  index as raw SQL.
* Test first: `test_db.py`.
  * The migration builds every table.
  * `UPDATE reps` raises, and `DELETE FROM reps` raises.
  * After inserting into `purge_grants` for user A, A's rows delete and B's still raise.
  * The `setlist_changes` triggers work the same way.
  * A second live entry for the same song in the same setlist raises IntegrityError, and a
    removed one does not.
  * The shift CHECK rejects 7.
* Acceptance: all of the above, and `alembic upgrade head` on an empty file is idempotent.

**1.4 Google sign-in (lift).**
* Files: `hosted/auth/google.py` and `routers/auth.py`, lifted from
  `discorso/engine/src/zibzib/auth/google.py` and `api/routers/auth.py`. Header comment names
  the source commit. Family, invite and allowlist logic is removed; `return_to` is added.
* Test first: `test_auth_google.py`, ported from discorso's tests with a fake JWKS.
  * `start` stores a hashed state.
  * The callback creates a user, and a second callback with the same `sub` reuses it.
  * The email must be verified.
  * The state is single-use and expires after 10 minutes.
  * The cookie flags are exact.
  * The session slides at most once an hour, and an expired session is deleted.
  * `return_to` accepts `/join/abc` and rejects `//evil.com`, `https://x` and `/\x`.
  * Logout deletes the row.
* Acceptance: everything passes, and no Google token is ever sent to the client.

**1.5 Request guards.**
* Files: `hosted/auth/deps.py`.
* Provides `current_user` (401 JSON `{"error":"signed_out"}`), `require_same_origin`, and a
  bearer-session dependency restricted by kind.
* Test first: `test_guards.py`.
  * A POST with a foreign Origin returns 403.
  * A POST with no Origin and the cookie passes.
  * A text/plain POST returns 415.
  * A bearer token of kind `agent` on `/songs` returns 401.
  * A revoked session returns 401.

**1.6 Blob store, upload, quota.**
* Files: `hosted/storage/blobs.py`, and `routers/songs.py` (upload only).
* Behaviour: stream to `/data/tmp` in 1 MiB chunks while hashing. Over `MAX_UPLOAD_MB` gives
  413. Run `ffprobe` (anything not audio gives 415). Atomically rename to `blobs/ab/<sha>`,
  or discard the temp file if the blob already exists. Insert the `songs` row and enqueue
  analysis. At this stage that is a stub queue holding `analysis_state='pending'`.
* Test first: `test_blobs.py`.
  * Two users upload identical bytes: one file, two songs, both quotas charged.
  * The temp directory is empty afterwards, including after a 413.
  * A client-supplied `sha256` field is ignored.
  * The path is sharded.
  * An over-quota upload gives 413 with `{used, quota}`.
  * A traversal in the filename has no effect, because the name is never used for the path.
* Acceptance: everything passes, and an upload of a 90 MB file stays within constant memory.

**1.7 Static web, sign-in page, `me`.**
* Files: `hosted/app.py` (StaticFiles for `web/`), `web/signin.html`, `web/api.js` (new: the
  one fetch wrapper; prefixes `/api/v1`, sends 401 to `/signin.html?return_to=`, and turns a
  409 `confirm` into a rejected `ConfirmNeeded` error), and `routers/me.py`.
* Test first: `test_static.py` (`/` without a session gives 302 to sign-in; with one, 200),
  and `web/tests/test_api_wrapper.mjs` (401 redirect, ConfirmNeeded).
* Acceptance: signing in in a browser shows the app shell.

**1.8 Container, backups, deploy (lift).** **Haiku.**
* Files: `Dockerfile`, `docker-compose.deploy.yml`, `.env.deploy.example`,
  `scripts/deploy-production.ps1`, `scripts/deploy-preflight.ps1`, `hosted/backup.py`,
  `docs/deploy.md`.
* Copies discorso's, with these changes:
  * Install `ffmpeg rubberband-cli` in the image.
  * The service is named `practice`, so it is unique on the proxy network.
  * Volume `practice_data` and bind mount `/opt/practice-backups`.
  * `mem_limit: 1536m`.
  * The healthcheck also asserts `rubberband --version` is ≥ 3, because R3 is required.
* Test first: `test_backup.py`, lifted (snapshot taken, the newest 14 kept, gzip valid).
* Acceptance: `docker build` succeeds locally and the container answers health.

**1.9 First deploy (owner).** Create the Google OAuth client with redirect URI
`https://practice.rambass.com/api/v1/auth/google/callback`. Add Cloudflare DNS for `practice`
(proxied, SSL Full). Add the NPM proxy host to `practice-prod-practice-1:8000` with
WebSockets on, `client_max_body_size 100m` and `proxy_read_timeout 180s`. Fill in `.env`,
then run `scripts/deploy-production.ps1`. Acceptance: you can sign in at
practice.rambass.com, and a snapshot appears the next morning.

### Phase 2: API port with ownership

**2.1 Access rules.**
* Files: `hosted/access.py`.
* Test first: `test_access.py`. One parametrised table with every row of §3.4 against the
  fixtures `owner`, `member`, `stranger`, `ex_member` (left), `removed_entry` and
  `deleted_setlist`. Every denial is a 404.
* Acceptance: 100 % branch coverage of `access.py`.

**2.2 Domain adapter and the three-layer resolution.**
* Files: `hosted/domain.py`, and `setlist.py`, which gains the pure
  `resolve(user_value, entry_value, derived) -> (value, source)`.
* Test first:
  * `test_setlist.py::test_resolve_precedence`: user beats entry beats derived, and an
    explicit 0 is not None (the bare-`None` rule from `SetlistEntry`'s docstring).
  * `test_domain.py`: the row → `manifest.Song` round trip, the `Rep` mapping, and a missing
    tuning deriving 0.

**2.3 Make `next_up`, `render` and `beats` repo-free.**
* Files: `practice.py`, `render.py`, `beats.py`.
* Adds `next_up_from`, `render_clip` with a `RenderSpec` dataclass plus `render_key(spec)`
  (§5.2), and `fit_span`. The old functions become thin wrappers.
* Test first: new tests for each core. `render_key` changes when any one field changes, and
  stays equal for an identical spec under a different section id. All existing tests stay
  green and unmodified.

**2.4 Songs router.**
* Files: `routers/songs.py`.
* Covers list, metadata-only create, get (the full `_song` payload per user, with the lazy
  `full_song` creation), patch (owner) and delete (owner, soft; the confirm protocol arrives
  in 3.3, so for now 409 when the song is in any shared setlist).
* Test first: `test_songs_api.py`.
  * The payload keys are a superset of today's `_song`, asserted by a key-set fixture copied
    from `test_server.py`.
  * A member gets a `full_song` section of their own on first GET.
  * A stranger gets 404.
  * A member's PATCH gets 404.
  * The `shift.source` field reports override, entry or derived.

**2.5 Sections and cues.**
* Files: `routers/sections.py`.
* Test first: an overlap is allowed and an exact duplicate span gets 400 (`sections.validate`).
  Deleting the `full_song` section gets 400 (`ensure_deletable`). User B's sections never
  appear in A's payload, even on the same song. The cue list round-trips.

**2.6 Reps and progress.**
* Files: `routers/reps.py`.
* Test first:
  * Re-posting the same id is a no-op 200.
  * A retraction is a new row and `ledger.resolve` honours it.
  * The readiness and progress numbers for a fixture ledger equal what `practice.progress`
    returns for the same reps loaded from JSONL. This is the equivalence test that Phase 6's
    verify step leans on.
  * Posting a rep for a song I cannot read gets 404.

**2.7 Media routes.**
* Files: `routers/songs.py` (audio, proxy, peaks, beats), `hosted/media.py`
  (`parse_byte_range` lifted from `server.py`, with its docstring).
* Test first: Range 206 and 416 behave like `test_server.py`'s range tests. The headers are
  `private, max-age=31536000, immutable` exactly when `?v=` matches the blob, and otherwise
  `no-store`. A stranger gets 404. **Haiku** for the lift.

**2.8 Interim render endpoint.**
* Files: `routers/renders.py`.
* FLAC, the RenderRunner reused, the cache written under `/data/cache/renders`, and
  `cache_entries` rows inserted, with no LRU yet. It answers `200 {url,key}` or 202, and
  `warm=1` behaves as today.
* Test first: with a fake render function, a miss gives 202 and then 200 with the same key.
  Two users with identical spans share a key. Off-grid `speed=31` gives 422. `shift=7`
  gives 422.

**2.9 Front-end port.**
* Files: `web/app.js`, `web/screens/*.js`, `web/player.js` (`renderUrl` becomes a JSON
  fetch, after which the immutable URL is fetched), `web/api.js`.
* Song ids replace slugs. Capture, library scan and Spotify import are hidden behind
  `capabilities`. Sign-out goes in the header.
* Test first: update `test_buffer_engine.mjs` and `test_hybrid_engine.mjs` for the
  two-step render fetch and the 422-stays-realtime path. `test_capabilities.mjs` checks that
  hidden screens are not routable.
* Acceptance: upload, draw a section, practise it at a rung, log reps, and see readiness on
  the hosted instance.

### Phase 3: live-shared setlists with warnings

**3.1 Setlist CRUD, entries and order.**
* Files: `routers/setlists.py`, `hosted/setlist_ops.py`.
* Every mutation runs one transaction that does three things: write the change, `version += 1`,
  and append to `setlist_changes` with `affected_members`.
* Test first: `test_setlists_api.py`.
  * Only the owner may mutate (member and stranger get 404).
  * Adding a song owned by someone else gets 400 ("you can only add your own songs").
  * A stale `expected_version` gets 409.
  * Reorder is a permutation check: a missing or extra id gets 400.
  * Every mutation appends exactly one change row.
  * Removal soft-deletes the entry, and re-adding the song keeps the members' overrides.

**3.2 Invites and join.**
* Files: `routers/invites.py`, `web/join.html` (or a route in `app.js`), plus the
  `return_to` plumbing.
* The token is `secrets.token_urlsafe(32)`. Only its hash is stored, and it is shown once.
  Failed lookups go through PairLimiter.
* Test first: `test_invites.py`.
  * Preview without a session gives 401, and with one shows the name, owner and counts.
  * Accept adds a member row and appends `member_joined`.
  * Accepting twice is idempotent.
  * Revoked, expired and max-uses-reached tokens all give 404.
  * After the owner revokes the invite, existing members stay.
  * A signed-out click on `/join/<t>` goes through Google and returns to `/join/<t>`
    (the `return_to` test).
  * Join requires a POST: a GET never joins anyone.

**3.3 Confirm protocol.**
* Files: `hosted/confirm.py`, used by entry removal, entry-default changes, setlist tuning
  changes, setlist deletion, member removal and song deletion.
* The counting rules:
  * For removals and deletions: `affected` = members other than the actor.
  * For a default change: `affected` = members with no override for that field.
  * If `affected > 0` and the body's `confirm_affected != affected`, the server returns 409
    `{"error":"confirm","affected":n,"names":[…≤5],"message":"Removing 'X' affects 3 people"}`.
* Test first: `test_confirm.py`.
  * 0 affected needs no confirm.
  * A matching count passes.
  * A stale count (someone joined in the meantime) gets 409 again with the new number.
  * A default change counts only the members without an override.

**3.4 Per-user overrides in every payload.**
* Files: `routers/setlists.py` (my-overrides), `domain.py`.
* Test first: a member's override changes only their own `shift.value`. The owner changing
  `default_shift` moves members without an override and leaves those with one. `tempo_pct`
  scales `target_speed` for readiness (the interpretation is pending Q7, so the scaling sits
  behind one function). `gain_db` adds to `loudness_gain_db` and is clamped to ±24.

**3.5 Live hub and the changed notice.**
* Files: `hosted/live.py`, `routers/live.py`, `web/live.js`, `web/screens/dashboard.js`.
* Every committed setlist change publishes `setlist_changed` to all members' sockets after the
  commit. `GET /setlists` reports `unseen_changes` (changes with `version > last_seen_version`
  and `actor != me`). The dashboard shows a "Changed since you last looked" strip listing the
  summaries, and `POST /seen` clears it.
* Test first:
  * `test_live.py` (Starlette's TestClient WebSocket): member B receives A's `entry_removed`
    within the same test, a stranger's socket receives nothing, and the socket closes on
    logout.
  * `test_unseen.py`: counting, and the clear.
  * `web/tests/test_changed_notice.mjs`.
* Acceptance: two browsers, one owner and one member. The owner removes a song and the member's
  dashboard updates at once, with the notice. A member who is practising that song keeps
  looping (the loop never stops) and sees a banner.

**3.6 Members, leave, share UI.**
* Files: `web/screens/setlist-share.js`, `web/confirm.js`.
* Covers the invite link with copy and revoke, the member list, leaving, and the generic
  confirm dialog that resends with `confirm_affected`.
* Test first: `test_members_api.py` (leave appends `member_left`; the owner cannot leave
  without deleting) and `web/tests/test_confirm_dialog.mjs`.

### Phase 4: cache and queue

**4.1 Opus codec and probe.**
* Files: `render.py` (`codec` in `render_clip`; the ffmpeg args
  `-c:a libopus -b:a 160k -vbr on -application audio -ar 48000`), `tools/opus-probe/`,
  `docs/03-audio-engine.md` ("Cache files" section).
* Test first (`needs_rubberband`): decode the Opus render with ffmpeg. The first impulse of a
  synthetic impulse-train source lands within 1 sample of the FLAC render's at 48 kHz, and the
  decoded length is at least `loop_end`.
* Acceptance: the probe passes in Chrome and Edge, and the results are committed under
  `tools/opus-probe/results/`.

**4.2 Job queue v2.**
* Files: `hosted/jobs.py`.
* Priorities 0–3, the per-user cap (429), dedup by key, `nice`, the analysis subprocess, and
  the startup re-enqueue of pending analyses.
* Test first: with fake jobs, priority order holds, the 5th queued job for one user gets 429,
  identical keys run once, and pending analysis is re-enqueued on startup.

**4.3 LRU, reconcile, quota report.**
* Files: `hosted/storage/cache.py`.
* Test first: eviction stops at the cap, never deletes `keep` or anything accessed in the last
  10 minutes, and goes in `last_access_at` order. The access bump is throttled. Reconcile
  removes files and rows that are orphaned on either side. `/me/storage` reports the totals.

**4.4 Warm, plan-ahead, render_ready.**
* Files: `routers/renders.py`, `web/player.js`.
* Test first: `warm=1` enqueues at priority 1, a hit enqueues the next rung at priority 2, and
  completion publishes `render_ready`. `test_hybrid_engine.mjs` swaps on `render_ready`
  before the next poll.

### Phase 5: agent and gx100 driver

* **5.1** `agent/` workspace member: `protocol.py` with the §6.4 pydantic models, plus a
  round-trip test that every message type serialises and parses. **Haiku** for the models.
* **5.2** Server: `routers/agent.py` (the WS, the hello/protocol check, `agent_devices`
  upsert) and the hub relay with `claim_input`. Tests use a fake agent client over the
  TestClient WS. Input reaches only the claiming socket. `select_patch` is refused
  server-side when the toggle is off.
* **5.3** The agent CLI: `pair`, `run` (reconnect with jittered backoff from 1 s to 60 s) and
  `allow-pc`. Tests: with `FakeDriver`, the local toggle produces `pc_disabled_locally`, and
  the credentials file is written with user-only ACL.
* **5.4** `gx100` repo: move the heavy dependencies to the `[lab]` extra (Q14). Then
  `drivers/gx100.py` over `gx100lab.device`. Tests use gx100lab's fake transport: PC range
  0–127, no CC#0 or CC#32 ever emitted, and the patch is restored after a sync.
* **5.5** Browser: `web/devices.js`, which picks the agent or Web MIDI and gates the UI.
  `test_devices_gating.mjs`. Acceptance: with the pedal plugged into the PC, a footswitch
  press on the hosted practice screen advances the section, and a section change sends a PC
  only when both toggles are on.
* **5.6** (later, 5b) Capture driver: the WASAPI loopback code from `capture.py` moves into
  the agent, and segments are uploaded through `POST /songs`. The raw recording stays on the
  agent's disk under the existing "not cache, unrepeatable" rule.

### Phase 6: migration and rollout

* **6.1** `POST /import/song` and `/import/reps` (cli bearer, idempotent). Tests: re-running
  an import leaves the counts unchanged, unknown slugs become tombstones, and retractions are
  preserved.
* **6.2** `woodshed migrate-local` and `--verify` (§8). Tests run against a fixture repo and
  a TestClient server, and the verify step passes.
* **6.3** `GET /export`. Test: a fixture repo goes through import and then export, and the
  diff is empty apart from the documented differences.
* **6.4** Rollout:
  * Migrate, verify, and practise on the hosted instance for one week with the local tool
    still installed.
  * Then delete `server.py`, `render_runner`'s local wiring, `capture_runner.py` and
    `capture_session.py` (capture is in the agent now), and `separate.py` (D4; recoverable
    from git).
  * `practice/reps.jsonl` stays in git, frozen, as the archive.
  * Add `scripts/pull-backup.ps1` to copy the snapshots to the PC (Q5).

### Phase 7: rename to "practice"

* Rename the GitHub repo from `paolodona/guitar-practice` to `paolodona/practice` (GitHub
  keeps a redirect).
* Rename the package `woodshed` to `practice`. First rename the **module** `practice.py` to
  `readiness.py`, because it would otherwise collide with the package name.
* `hosted/` becomes `practice/server/`, the CLI becomes `practice`, `WoodshedError` becomes
  `PracticeError`, the env prefix is already `PRACTICE_`, and "Woodshed" is replaced across
  docs and UI copy in one pass (CLAUDE.md says the name is load-bearing nowhere).
* Tests: the full suite, plus `test_packaging.py` asserting no `woodshed` import remains.
* **Haiku**, in two steps: first the module rename alone, then the package rename.

---

## 10. Risks and open questions for the owner

1. **Hosting and sharing commercial recordings.** A private locker is one thing. D8 streams
   an owner's uploaded commercial audio to every member of a setlist, which is closer to the
   "publishing" that CLAUDE.md's "Don't commit audio" rule exists to avoid. **Recommendation:**
   Terms that put the responsibility on the uploader, a takedown contact, and a per-user
   upload quota. Do you accept that risk, or should members get audio only for songs whose
   owner ticked "I have the right to share this with my band"?
2. **Rubber Band licensing.** The server calling the CLI is fine. Serving the GPL
   `rubberband.wasm` worklet to the public is distribution, so `web/` would need to be
   GPL-compatible and published, or a commercial licence bought, or the real-time engine
   moved to SoundTouch (LGPL; worse at ratio 2). Which one?
3. **VPS headroom.** RAM is 4 GB (discorso's doc). Disk is not recorded anywhere. Before task
   1.9, run `df -h /` and `free -h` and paste the results. The defaults (6 GB render cache,
   1 GB per user, a 1.5 GB container limit) assume a 40 GB CX22.
4. **Opus in Safari.** Until the probe has run there, Safari and iPad users get FLAC. That is
   about 5.5× the bytes for them. Acceptable?
5. **Off-server backups.** Discorso chose none. Here the reps ledger is the irreplaceable data.
   Should `pull-backup.ps1` copy the nightly snapshots to the PC on a schedule?
6. **When the owner removes a song or deletes a setlist**, members lose access to its audio.
   Their sections and reps stay but cannot be practised. Confirm there is no "keep my own copy"
   in v1, since a copy would mean redistributing the audio.
7. **What does the entry's "default tempo" mean?** This doc reads it as `tempo_pct`, "the band
   plays it at X % of the record", which scales each section's `target_speed` and therefore
   readiness. The alternative is a default *starting* speed. One function holds the
   interpretation (task 3.4).
8. **Members start with no sections** except `full_song`. Should an owner be able to publish
   their sections as a template that members copy once and then own? It would be opt-in,
   and would not change D10.
   **Decided: no** (Paolo, 2026-12-22). Sections stay private to each user and there is no
   way to copy or share them between users: each person marks their own. See
   `docs/11-ux-review.md`.
9. **Open sign-up needs the Google consent screen set to "In production"**, which requires a
   homepage and a privacy page. Who writes the privacy page, and is "testing mode, add test
   users" acceptable for the beta, as discorso did it?
10. **Account deletion against append-only.** The `purge_grants` path (§3.2) is the only
    delete. Is an admin-run purge on request enough for v1?
11. **Footswitch latency through the relay** is about 40–100 ms. If that is not good enough at
    the pedal, a loopback channel from the agent to the page comes next.
12. **Capture moves into the agent (5b) and is hidden in v1.** Is losing in-browser capture at
    cutover acceptable, or does 5b have to land before Phase 6?
13. **Spotify import** (metadata only) is hidden in v1. Keep it, or drop it?
14. **Changing `gx100`'s `pyproject.toml`** to make `gx100lab` light (§7). OK to do this in
    that repo?
15. **Roles.** v1 has only owner and member, and no ownership transfer. Does a band need a
    second editor?
16. **Agent distribution.** v1 is `uv tool install` from git, which suits the owner. A
    non-developer singer with a USB foot controller would need a packaged exe (PyInstaller).
    Is that wanted for v1?
17. **Abuse under open sign-up.** The quota, the 4-job cap and PairLimiter bound the damage.
    There is no global user cap. Should there be a kill switch, `PRACTICE_SIGNUP=closed`, as
    discorso has?

## Gig readiness (2026-12-23)

The setlist screen answers "how far am I from being ready for the gig?" with one card above the
songs. The rules live in `src/woodshed/gig.py`; `routers/dashboard.py` feeds it my sections and
my reps, so two members of one setlist see different numbers.

* **Progress** is the mean over songs with a recording. A song is half parts
  (`practice.song_readiness`) and half runs (`min(runs, target) / target`); with no sections
  marked it is all runs.
* **A run** is a completed full-song pass at 100 % (times the setlist `tempo_pct`) or faster,
  clean or not. Runs played outside the app are not logged; there is deliberately no "+1" button.
* **Freshness** is shown beside the bar, never subtracted from it: never played, never run
  through, gone quiet (no run in 21 days).
* **Forecast**, in minutes of playing: runs left times song length, plus the speed rungs left in
  each section (assumes no fluffed reps, so it runs low). Pace is the last 28 days; with under
  14 days of history only the weekly need is given.
* **Next up**: never-played songs first, then `gap * weight_gap + staleness * weight_cold`.
  Parts under 80 % are drilled before the song is suggested as a full run.
* **The owner sets** the gig date and runs per song on the card
  (`PATCH /setlists/{id}` `{date, runs_target}`, migration 0003).

## Learn the fretboard (2026-12-26)

`#/fretboard`, linked from the dashboard's title. A note and a string are called ("A, G string"),
I find it, and the time it took is one row in `fret_answers` (migration 0004, append-only, private
to me). The rules live in `src/woodshed/fretboard.py`, which replays those rows on every
`GET /fretboard`; the round is `web/fretboard.js`, the ear `web/pitch.js`, the screen
`web/screens/fretboard.js`. `design/Fretboard.mockup.html` is the mockup Paolo approved.

* **The neck** is 108 positions: fret 15 on the low E up to 19 on the high E. My **usual time** for
  a position is a moving average (each answer replaces 40 %); a wrong first try always makes it
  worse. A new position starts at 4 s, so one lucky answer does not light it.
* **Lit** is a usual time under 2.5 s (instant: under 1.5 s). It **fades** after 21 days unplayed,
  and one quick answer brings it back.
* **Six stages**, each containing the last, from naturals to fret 5 to the whole neck. The next one
  opens when 90 % of a stage is lit, and an open stage never closes, faded or not.
* **Steps inside a stage** (2026-12-28, `fretboard._steps`): naturals to fret 5 a string at a time,
  sharps and flats two strings at a time, past fret 5 a band of frets across the neck (6-7, 8-9,
  10-12; then 13-15, 16 up), then everything opened so far, mixed. Before this, a newly opened stage
  asked up to 12 unseen notes in its first round and each came back less than once a round. A step
  opens at the stage's own 90 %, and never closes; a stage does not open until every step has. Calls stay near in a step: one call at most from
  more than three frets away, because a jump up the neck is as hard as one across it.
* **A round inside a step:** up to 4 new notes, each shown (untimed, **never recorded**) and then
  asked 3 times at widening gaps; 5 from the step before; 3 reviews (2 nearby, 1 anywhere); the
  step's still-slow notes twice. A note still slow and not played for 3 weeks is shown again.
* **Spacing and irregular practice:** each separate day a note is quick and right first time, its
  next review moves out (1, 3, 7, 14, 30 days); a miss or slow answer brings it back to 1. Three such
  days is **solid**. A long gap never counts against a quick answer. After a break, while a quarter or
  more of what I know has faded, rounds only warm that up: no backlog, nothing new, nothing closed.
  All of it is replayed from `fret_answers`; nothing new is stored. The evidence for the step sizes
  and call counts is judgement; for spacing and retrieval practice it is research.
* **A mixed round** (everything opened, 20 calls): mixed (ten slowest, up to five new or faded, the rest those I have gone
  longest without), weak spots, or a sweep of the whole stage. Notes not yet lit are called more
  often than lit ones: in a mixed round the five slowest of them twice, and in a stage with few notes
  they also take most of the repeats. A missed note is called again three calls later. A round's
  answers are sent when it ends; stopping early asks Keep or Discard (the ledger is never edited). I
  race "usual me": the same notes at my usual time for each.
* **Tuning** is a per-user setting (`settings.fretboard`), stored per answer. Names stay standard;
  only the pitch played and listened for moves, string by string, so drop tunings are exact.
* **The microphone hears a pitch, not a string**, so the same note elsewhere on the neck also
  passes. Tapping the neck is the alternative and does check the string. An octave out is a hint,
  not a miss. Audio is analysed in the browser and never sent or stored.
* **Telling a string from a voice** (2026-12-27): a string holds its pitch and a voice glides, so a
  note counts only once it has held still: 5 frames within 25 cents for the note asked for, 8
  within 20 for any other. There is no loudness gate to speak of, because an unplugged electric is
  as quiet as the room; hum and hiss are filtered out first. Measured with sampled guitars over a
  noisy room and 74 s of recorded speech: at a tenth of a normal level the first version heard 7
  of 176 notes and this one 147 of 176; speech alone went from 6.5 wrong notes a minute to 0.8, plus 0.8 a
  minute that pass as the right one. Talk as loud as the guitar still hides notes (about a third).
* **Home is the neck and Start** (Paolo, 2026-12-27: less on screen). The neck reaches only as far
  as the stages opened so far; numbers, stages, weak spots and the sweep are behind Stats, and
  tuning, answer mode, sounds and the mic check behind the ⋯. The tab is called Notes, because
  "Fretboard" does not fit four tabs on a phone; the address stays `#/fretboard`. The neck always runs across the
  screen: upright, a phone scrolls along it; held sideways it shows the whole neck without scrolling.
* **The app does not listen while it is speaking or playing the call**; the clock starts after. A
  note already ringing by then counts, timed from when the call appeared.
* **The play/pause foot switch or Space** starts a round.
* `GET /export` carries the rows as `practice/fretboard.jsonl`.

## Scales (2026-12-27)

`#/scales`, beside the trainer in the dashboard's title. Key, scale (minor and major pentatonic, the
seven modes, harmonic minor), and positions: 1 to 5 with two notes a string, 1 to 7 with three. Positions add up
(1 and 2 together, placed side by side) and so do strings (G and D alone, along the neck); in each
row All, or nothing picked, is every one, and All positions is the whole neck.
Roots are filled; the notes read as names or as degrees; Play (or the play/pause foot switch) walks
what is shown up and down, in the trainer's tuning.

`web/scales.js` computes every shape by climbing the scale from one of its notes on the low string;
no diagram is stored. **Shape 1 starts on the root of the chosen scale**, so A major pentatonic's
shape 1 is the box many books call shape 2 of its relative minor. In a drop tuning the dropped
string's notes move to where they sound. Below the neck are the scale's chords, each a way into
Triads. The server knows nothing about this page:
the last choice is kept in the browser.

## Guitar or bass (2026-12-27)

One setting, `settings.fretboard.instrument`, for all four of the neck's pages: guitar, or a bass with 4
(EADG), 5 (BEADG) or 6 (BEADGC) strings. The necks are `fretboard.INSTRUMENTS`; the server sends
the chosen one's strings, and the browser draws, plays and listens from those.

* **An overtone is not the note** (2026-12-28: a low E was heard as B). The detector took the first
  repeat clear enough, which a strong third harmonic is. It now takes the first that is also within
  0.03 of the best one. Measured on the 106 note recordings in `web/vendor/notes`, a frame every
  35 ms from 0.2 to 1.1 s: guitar wrong frames 9.4 % before, 6.4 % at 0.1, 0.2 % at 0.05, none at
  0.03; bass none before or after. A real instrument through a real microphone is still untested.
* **Each instrument is learnt separately.** `fret_answers.instrument` (migration 0005) defaults to
  `guitar`, which is what every earlier row was. `string` counts from that instrument's lowest.
  `GET /fretboard` takes `?instrument=`, else the setting.
* **The tuning is shared between instruments**, because a band tunes together. A drop tuning lowers
  the low E string on all of them, also on a bass with a B below it.
* **The ear is told the range** the instrument can make, so a bass is looked for down to its low B
  and its overtones are not. Measured with four sampled basses from B0 up, also with everything
  under about 110 Hz filtered away as a phone's microphone does: 44 of 44 notes each, at a tenth of
  a normal level too.
* The app's own tone for low notes has overtones, because a phone's speaker cannot make a 41 Hz one.

## Finder and Triads (2026-12-27)

Paolo's spreadsheet "The Matrix", as two pages; `design/Tools.mockup.html` is the design. All of it is
browser code (`web/chords.js`, pure): nothing is sent to the server, and what was last picked
is kept in this browser (`web/picks.js`), which is also how one page opens another on a scale or chord.

* **Finder** (`#/finder`): a few notes in, the scales that have them all out, commonest first, then
  the chosen one's chords and three progressions. The first note is **home**, unless three notes
  are a triad, whose root is; a menu moves it. When several scales fit it offers the two notes, a
  semitone apart, that split them most evenly. When none does it lists those that miss one note.
* It **listens** with the trainer's ear, so one note at a time: a strummed chord is not taken apart.
  A tuning a whole step down still writes E for the open E string, as on the other pages. In
  a drop tuning the low string is written as it sounds. It stops listening when the app makes a sound.
* **Triads** (`#/triads`): major, minor, diminished, augmented on any three neighbouring strings, in
  three inversions, each as low on the neck as it goes, and the keys the chord is in. With the low
  string dropped the shapes move, there and on Scales (2026-12-27); the trainer's calls stay standard.
* Notes are spelled for the scale or chord they are in; only Finder's buttons have fixed names.
* **Harmonic minor** joined the scales, with three-notes-a-string shapes like the modes.
* The four pages share `web/tools.js`: the tabs, and for all but the trainer the settings sheet, the
  sound and the chord buttons.
* Not built, waiting until Paolo misses them: sevenths and full open or barre shapes (the tab then
  becomes Chords), a "find this triad" drill, and a key on each song, so that a song opens its scale
  and chords moved with its transpose.
