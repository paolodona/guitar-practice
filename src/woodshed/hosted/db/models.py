"""SQLModel tables for every table in docs/09 section 3.2 (Phase 5's included, so
migration 0001 is complete).

The migration (`migrations/versions/0001_initial.py`) is hand-written SQL and is
the source of truth for constraints, triggers and the partial indexes; these
models are the typed face the routers use. `tests/hosted/test_db.py` asserts the
two agree on table and column names.

IDs are `uuid4().hex` TEXT unless noted. Timestamps are ISO-8601 UTC TEXT.
"""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import CheckConstraint, Index, UniqueConstraint, text
from sqlmodel import Field, SQLModel


def new_id() -> str:
    return uuid4().hex


def now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


# identity -------------------------------------------------------------------


class User(SQLModel, table=True):
    __tablename__ = "users"
    id: str = Field(default_factory=new_id, primary_key=True)
    google_sub: str = Field(unique=True)
    email: str
    display_name: str | None = None
    settings_json: str = "{}"
    upload_quota_bytes: int = 1073741824
    is_admin: int = 0
    created_at: str = Field(default_factory=now_iso)
    last_login_at: str | None = None
    disabled_at: str | None = None


class OauthState(SQLModel, table=True):
    __tablename__ = "oauth_states"
    state_hash: str = Field(primary_key=True)
    code_verifier: str
    nonce: str
    return_to: str | None = None
    created_at: str = Field(default_factory=now_iso)
    expires_at: str


class AuthSession(SQLModel, table=True):
    __tablename__ = "auth_sessions"
    __table_args__ = (CheckConstraint("kind IN ('browser','agent','cli')", name="auth_kind"),)
    id: str = Field(default_factory=new_id, primary_key=True)
    user_id: str = Field(foreign_key="users.id")
    kind: str
    label: str | None = None
    token_hash: str = Field(unique=True)
    created_at: str = Field(default_factory=now_iso)
    last_seen_at: str | None = None
    expires_at: str
    revoked_at: str | None = None


class PairingCode(SQLModel, table=True):
    __tablename__ = "pairing_codes"
    __table_args__ = (CheckConstraint("kind IN ('agent','cli')", name="pairing_kind"),)
    code_hash: str = Field(primary_key=True)
    user_id: str = Field(foreign_key="users.id")
    kind: str
    created_at: str = Field(default_factory=now_iso)
    expires_at: str
    used_at: str | None = None


# audio ----------------------------------------------------------------------


class AudioBlob(SQLModel, table=True):
    __tablename__ = "audio_blobs"
    __table_args__ = (
        CheckConstraint("analysis_state IN ('pending','done','failed')", name="analysis_state"),
    )
    sha256: str = Field(primary_key=True)
    bytes: int
    ext: str
    duration_s: float | None = None
    sample_rate: int | None = None
    channels: int | None = None
    analysis_state: str = "pending"
    analysis_error: str | None = None
    measured_json: str | None = None
    created_at: str = Field(default_factory=now_iso)


# declarations ---------------------------------------------------------------


class Song(SQLModel, table=True):
    __tablename__ = "songs"
    __table_args__ = (UniqueConstraint("owner_id", "legacy_slug"),)
    id: str = Field(default_factory=new_id, primary_key=True)
    owner_id: str = Field(foreign_key="users.id")
    blob_sha256: str | None = Field(default=None, foreign_key="audio_blobs.sha256")
    legacy_slug: str | None = None
    title: str
    artist: str | None = None
    album: str | None = None
    recording_tuning: str | None = None
    spotify_id: str | None = None
    source_note: str | None = None
    tempo_bpm: float = 0
    tempo_source: str | None = None
    grid_offset_s: float = 0
    time_signature: str = "4/4"
    tempo_confidence: float | None = None
    loudness_lufs: float = 0
    loudness_peak_dbfs: float = 0
    loudness_source: str | None = None
    created_at: str = Field(default_factory=now_iso)
    updated_at: str = Field(default_factory=now_iso)
    deleted_at: str | None = None


class Setlist(SQLModel, table=True):
    __tablename__ = "setlists"
    id: str = Field(default_factory=new_id, primary_key=True)
    owner_id: str = Field(foreign_key="users.id")
    name: str
    tuning: str | None = None
    date: str | None = None
    venue: str | None = None
    notes: str | None = None
    runs_target: int | None = None  # None = gig.RUNS_TARGET (migration 0003)
    version: int = 0
    created_at: str = Field(default_factory=now_iso)
    updated_at: str = Field(default_factory=now_iso)
    deleted_at: str | None = None


class SetlistMember(SQLModel, table=True):
    __tablename__ = "setlist_members"
    __table_args__ = (CheckConstraint("role IN ('owner','member')", name="member_role"),)
    setlist_id: str = Field(foreign_key="setlists.id", primary_key=True)
    user_id: str = Field(foreign_key="users.id", primary_key=True)
    role: str
    joined_at: str = Field(default_factory=now_iso)
    via_invite_id: str | None = None
    last_seen_version: int = 0


class SetlistEntry(SQLModel, table=True):
    __tablename__ = "setlist_entries"
    __table_args__ = (
        CheckConstraint("default_shift BETWEEN -6 AND 6", name="entry_shift"),
        CheckConstraint("default_tempo_pct BETWEEN 25 AND 150", name="entry_tempo"),
        CheckConstraint("default_gain_db BETWEEN -24 AND 24", name="entry_gain"),
        Index(
            "live_entry", "setlist_id", "song_id", unique=True,
            sqlite_where=text("removed_at IS NULL"),
        ),
    )
    id: str = Field(default_factory=new_id, primary_key=True)
    setlist_id: str = Field(foreign_key="setlists.id")
    song_id: str = Field(foreign_key="songs.id")
    position: int
    default_shift: int | None = None
    default_tempo_pct: float | None = None
    default_gain_db: float | None = None
    added_by: str = Field(foreign_key="users.id")
    added_at: str = Field(default_factory=now_iso)
    removed_at: str | None = None


class SetlistInvite(SQLModel, table=True):
    __tablename__ = "setlist_invites"
    id: str = Field(default_factory=new_id, primary_key=True)
    setlist_id: str = Field(foreign_key="setlists.id")
    token_hash: str = Field(unique=True)
    created_by: str = Field(foreign_key="users.id")
    created_at: str = Field(default_factory=now_iso)
    expires_at: str | None = None
    max_uses: int | None = None
    uses: int = 0
    revoked_at: str | None = None


class SetlistChange(SQLModel, table=True):
    """Append-only (triggers). `kind`: entry_added | entry_removed | reordered |
    defaults_changed | renamed | tuning_changed | member_joined | member_left |
    member_removed | deleted."""

    __tablename__ = "setlist_changes"
    __table_args__ = {"sqlite_autoincrement": True}
    seq: int | None = Field(default=None, primary_key=True)
    setlist_id: str = Field(foreign_key="setlists.id")
    version: int
    actor_id: str = Field(foreign_key="users.id")
    kind: str
    payload_json: str | None = None
    affected_members: int = 0
    created_at: str = Field(default_factory=now_iso)


class PurgeGrant(SQLModel, table=True):
    """Empty in normal operation. `practice admin purge-user` inserts a row, deletes
    that user's append-only rows, and removes the row, in one transaction."""

    __tablename__ = "purge_grants"
    user_id: str = Field(primary_key=True)
    granted_at: str = Field(default_factory=now_iso)


# private per user -----------------------------------------------------------


class Section(SQLModel, table=True):
    __tablename__ = "sections"
    __table_args__ = (
        CheckConstraint("end_s > start_s", name="section_span"),
        UniqueConstraint("user_id", "song_id", "key"),
        UniqueConstraint("user_id", "song_id", "start_s", "end_s"),
    )
    id: str = Field(default_factory=new_id, primary_key=True)
    user_id: str = Field(foreign_key="users.id")
    song_id: str = Field(foreign_key="songs.id")
    key: str
    name: str
    start_s: float
    end_s: float
    snapped: str | None = None
    target_speed: float | None = None
    start_speed: float | None = None
    ladder_step: float | None = None
    reps_to_advance: int | None = None
    notes: str | None = None
    counts_toward_readiness: int = 1
    lead_in_beats: int | None = None
    full_song: int = 0
    created_at: str = Field(default_factory=now_iso)
    updated_at: str = Field(default_factory=now_iso)


class UserSongSettings(SQLModel, table=True):
    __tablename__ = "user_song_settings"
    user_id: str = Field(foreign_key="users.id", primary_key=True)
    song_id: str = Field(foreign_key="songs.id", primary_key=True)
    practice_json: str = "{}"
    tempo_override_json: str | None = None


class UserEntryOverride(SQLModel, table=True):
    """Keyed by song, not entry, so it survives remove and re-add."""

    __tablename__ = "user_entry_overrides"
    __table_args__ = (CheckConstraint("shift BETWEEN -6 AND 6", name="override_shift"),)
    user_id: str = Field(foreign_key="users.id", primary_key=True)
    setlist_id: str = Field(foreign_key="setlists.id", primary_key=True)
    song_id: str = Field(foreign_key="songs.id", primary_key=True)
    shift: int | None = None
    tempo_pct: float | None = None
    gain_db: float | None = None
    updated_at: str = Field(default_factory=now_iso)


class Cue(SQLModel, table=True):
    __tablename__ = "cues"
    __table_args__ = (UniqueConstraint("user_id", "song_id", "driver", "at_s"),)
    id: str = Field(default_factory=new_id, primary_key=True)
    user_id: str = Field(foreign_key="users.id")
    song_id: str = Field(foreign_key="songs.id")
    at_s: float
    driver: str
    payload_json: str = "{}"


class Rep(SQLModel, table=True):
    """The ledger. Append-only (triggers). `section_key` is a key, not an FK:
    deleting a section never orphans a row."""

    __tablename__ = "reps"
    __table_args__ = (Index("reps_by_song", "user_id", "song_id", "section_key", "t"),)
    id: str = Field(primary_key=True)  # client-generated uuid hex
    user_id: str = Field(foreign_key="users.id")
    song_id: str = Field(foreign_key="songs.id")
    section_key: str
    t: str
    received_at: str = Field(default_factory=now_iso)
    speed: float
    semitones: int = 0
    pass_: int = Field(sa_column_kwargs={"name": "pass"}, default=1)
    clean: int | None = None
    loop_s: float | None = None
    setlist_id: str | None = Field(default=None, foreign_key="setlists.id")
    source: str | None = None
    retracted: int = 0
    retracts: str | None = None
    rewind_to: float | None = None  # a "go back to" mark, not a rep (migration 0002)


class FretAnswer(SQLModel, table=True):
    """The fretboard trainer's ledger (migration 0004). Append-only (triggers), like `reps`;
    `woodshed.fretboard` replays it."""

    __tablename__ = "fret_answers"
    __table_args__ = (Index("fret_answers_by_user", "user_id", "t"),)
    id: str = Field(primary_key=True)  # client-generated uuid hex
    user_id: str = Field(foreign_key="users.id")
    round_id: str
    t: str
    received_at: str = Field(default_factory=now_iso)
    string: int  # 0 is the lowest
    fret: int
    seconds: float
    missed: int = 0
    source: str
    tuning: str | None = None
    instrument: str = "guitar"  # migration 0005; `string` counts from its lowest


# devices (Phase 5) ----------------------------------------------------------


class AgentDevice(SQLModel, table=True):
    __tablename__ = "agent_devices"
    __table_args__ = (UniqueConstraint("session_id", "driver", "device_id"),)
    id: str = Field(default_factory=new_id, primary_key=True)
    session_id: str = Field(foreign_key="auth_sessions.id")
    driver: str
    device_id: str
    name: str | None = None
    send_program_changes: int = 0
    patches_json: str | None = None
    patches_synced_at: str | None = None


# derived (safe to drop) -----------------------------------------------------


class CacheEntry(SQLModel, table=True):
    __tablename__ = "cache_entries"
    __table_args__ = (
        CheckConstraint("kind IN ('render','proxy','peaks','beats')", name="cache_kind"),
    )
    key: str = Field(primary_key=True)
    kind: str
    blob_sha256: str = Field(foreign_key="audio_blobs.sha256")
    rel_path: str
    bytes: int
    created_at: str = Field(default_factory=now_iso)
    last_access_at: str = Field(default_factory=now_iso)
