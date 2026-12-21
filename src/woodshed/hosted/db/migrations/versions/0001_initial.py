"""0001 initial: every table in docs/09 section 3.2, the append-only triggers and the
partial/secondary indexes, as raw SQL (a migration is frozen; models.py is not).

Revision ID: 0001_initial
Revises:
"""

from alembic import op

revision = "0001_initial"
down_revision = None
branch_labels = None
depends_on = None

_NOW = "(strftime('%Y-%m-%dT%H:%M:%SZ','now'))"

TABLES = f"""
CREATE TABLE users (
    id TEXT PRIMARY KEY,
    google_sub TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    display_name TEXT,
    settings_json TEXT NOT NULL DEFAULT '{{}}',
    upload_quota_bytes INTEGER NOT NULL DEFAULT 1073741824,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT {_NOW},
    last_login_at TEXT,
    disabled_at TEXT
);
CREATE TABLE oauth_states (
    state_hash TEXT PRIMARY KEY,
    code_verifier TEXT NOT NULL,
    nonce TEXT NOT NULL,
    return_to TEXT,
    created_at TEXT NOT NULL DEFAULT {_NOW},
    expires_at TEXT NOT NULL
);
CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('browser','agent','cli')),
    label TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT {_NOW},
    last_seen_at TEXT,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);
CREATE TABLE pairing_codes (
    code_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('agent','cli')),
    created_at TEXT NOT NULL DEFAULT {_NOW},
    expires_at TEXT NOT NULL,
    used_at TEXT
);
CREATE TABLE audio_blobs (
    sha256 TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL,
    ext TEXT NOT NULL,
    duration_s REAL,
    sample_rate INTEGER,
    channels INTEGER,
    analysis_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (analysis_state IN ('pending','done','failed')),
    analysis_error TEXT,
    measured_json TEXT,
    created_at TEXT NOT NULL DEFAULT {_NOW}
);
CREATE TABLE songs (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    blob_sha256 TEXT REFERENCES audio_blobs(sha256),
    legacy_slug TEXT,
    title TEXT NOT NULL,
    artist TEXT,
    album TEXT,
    recording_tuning TEXT,
    spotify_id TEXT,
    source_note TEXT,
    tempo_bpm REAL NOT NULL DEFAULT 0,
    tempo_source TEXT,
    grid_offset_s REAL NOT NULL DEFAULT 0,
    time_signature TEXT NOT NULL DEFAULT '4/4',
    tempo_confidence REAL,
    loudness_lufs REAL NOT NULL DEFAULT 0,
    loudness_peak_dbfs REAL NOT NULL DEFAULT 0,
    loudness_source TEXT,
    created_at TEXT NOT NULL DEFAULT {_NOW},
    updated_at TEXT NOT NULL DEFAULT {_NOW},
    deleted_at TEXT,
    UNIQUE (owner_id, legacy_slug)
);
CREATE TABLE setlists (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    tuning TEXT,
    date TEXT,
    venue TEXT,
    notes TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT {_NOW},
    updated_at TEXT NOT NULL DEFAULT {_NOW},
    deleted_at TEXT
);
CREATE TABLE setlist_members (
    setlist_id TEXT NOT NULL REFERENCES setlists(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('owner','member')),
    joined_at TEXT NOT NULL DEFAULT {_NOW},
    via_invite_id TEXT,
    last_seen_version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (setlist_id, user_id)
);
CREATE TABLE setlist_entries (
    id TEXT PRIMARY KEY,
    setlist_id TEXT NOT NULL REFERENCES setlists(id),
    song_id TEXT NOT NULL REFERENCES songs(id),
    position INTEGER NOT NULL,
    default_shift INTEGER CHECK (default_shift BETWEEN -6 AND 6),
    default_tempo_pct REAL CHECK (default_tempo_pct BETWEEN 25 AND 150),
    default_gain_db REAL CHECK (default_gain_db BETWEEN -24 AND 24),
    added_by TEXT NOT NULL REFERENCES users(id),
    added_at TEXT NOT NULL DEFAULT {_NOW},
    removed_at TEXT
);
CREATE UNIQUE INDEX live_entry ON setlist_entries(setlist_id, song_id) WHERE removed_at IS NULL;
CREATE TABLE setlist_invites (
    id TEXT PRIMARY KEY,
    setlist_id TEXT NOT NULL REFERENCES setlists(id),
    token_hash TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT {_NOW},
    expires_at TEXT,
    max_uses INTEGER,
    uses INTEGER NOT NULL DEFAULT 0,
    revoked_at TEXT
);
CREATE TABLE setlist_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    setlist_id TEXT NOT NULL REFERENCES setlists(id),
    version INTEGER NOT NULL,
    actor_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL,
    payload_json TEXT,
    affected_members INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT {_NOW}
);
CREATE TABLE purge_grants (
    user_id TEXT PRIMARY KEY,
    granted_at TEXT NOT NULL DEFAULT {_NOW}
);
CREATE TABLE sections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    song_id TEXT NOT NULL REFERENCES songs(id),
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    start_s REAL NOT NULL,
    end_s REAL NOT NULL CHECK (end_s > start_s),
    snapped TEXT,
    target_speed REAL,
    start_speed REAL,
    ladder_step REAL,
    reps_to_advance INTEGER,
    notes TEXT,
    counts_toward_readiness INTEGER NOT NULL DEFAULT 1,
    lead_in_beats INTEGER,
    full_song INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT {_NOW},
    updated_at TEXT NOT NULL DEFAULT {_NOW},
    UNIQUE (user_id, song_id, key),
    UNIQUE (user_id, song_id, start_s, end_s)
);
CREATE TABLE user_song_settings (
    user_id TEXT NOT NULL REFERENCES users(id),
    song_id TEXT NOT NULL REFERENCES songs(id),
    practice_json TEXT NOT NULL DEFAULT '{{}}',
    tempo_override_json TEXT,
    PRIMARY KEY (user_id, song_id)
);
CREATE TABLE user_entry_overrides (
    user_id TEXT NOT NULL REFERENCES users(id),
    setlist_id TEXT NOT NULL REFERENCES setlists(id),
    song_id TEXT NOT NULL REFERENCES songs(id),
    shift INTEGER CHECK (shift BETWEEN -6 AND 6),
    tempo_pct REAL,
    gain_db REAL,
    updated_at TEXT NOT NULL DEFAULT {_NOW},
    PRIMARY KEY (user_id, setlist_id, song_id)
);
CREATE TABLE cues (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    song_id TEXT NOT NULL REFERENCES songs(id),
    at_s REAL NOT NULL,
    driver TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{{}}',
    UNIQUE (user_id, song_id, driver, at_s)
);
CREATE TABLE reps (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    song_id TEXT NOT NULL REFERENCES songs(id),
    section_key TEXT NOT NULL,
    t TEXT NOT NULL,
    received_at TEXT NOT NULL DEFAULT {_NOW},
    speed REAL NOT NULL,
    semitones INTEGER NOT NULL DEFAULT 0,
    pass INTEGER NOT NULL DEFAULT 1,
    clean INTEGER,
    loop_s REAL,
    setlist_id TEXT REFERENCES setlists(id),
    source TEXT,
    retracted INTEGER NOT NULL DEFAULT 0,
    retracts TEXT
);
CREATE INDEX reps_by_song ON reps(user_id, song_id, section_key, t);
CREATE TABLE agent_devices (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES auth_sessions(id),
    driver TEXT NOT NULL,
    device_id TEXT NOT NULL,
    name TEXT,
    send_program_changes INTEGER NOT NULL DEFAULT 0,
    patches_json TEXT,
    patches_synced_at TEXT,
    UNIQUE (session_id, driver, device_id)
);
CREATE TABLE cache_entries (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('render','proxy','peaks','beats')),
    blob_sha256 TEXT NOT NULL REFERENCES audio_blobs(sha256),
    rel_path TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT {_NOW},
    last_access_at TEXT NOT NULL DEFAULT {_NOW}
);
"""


def _append_only(table: str, owner_column: str) -> str:
    """No UPDATE ever; DELETE only for a user holding a purge grant."""
    return f"""
CREATE TRIGGER {table}_no_update BEFORE UPDATE ON {table}
BEGIN SELECT RAISE(ABORT, '{table} is append-only'); END;
CREATE TRIGGER {table}_no_delete BEFORE DELETE ON {table}
WHEN NOT EXISTS (SELECT 1 FROM purge_grants WHERE user_id = OLD.{owner_column})
BEGIN SELECT RAISE(ABORT, '{table} is append-only'); END;
"""


def _statements(script: str) -> list[str]:
    """Split on `;` at a line end, keeping a trigger body (BEGIN ... END;) whole."""
    out, buf = [], []
    for line in script.splitlines():
        buf.append(line)
        stripped = line.strip()
        if stripped.endswith(";"):
            joined = "\n".join(buf)
            if "CREATE TRIGGER" in joined and "END;" not in stripped and "END;" not in joined:
                continue
            out.append(joined)
            buf = []
    return [s for s in out if s.strip()]


def upgrade() -> None:
    script = TABLES + _append_only("reps", "user_id") + _append_only("setlist_changes", "actor_id")
    for stmt in _statements(script):
        op.execute(stmt)


def downgrade() -> None:
    raise NotImplementedError("0001 is the initial schema; drop the database instead")
