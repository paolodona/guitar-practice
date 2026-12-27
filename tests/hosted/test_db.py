"""docs/09 task 1.3: schema, append-only triggers, partial index, pragmas."""

from __future__ import annotations

import sqlite3

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DatabaseError, IntegrityError
from sqlmodel import SQLModel

from woodshed.hosted.db import models  # noqa: F401  (registers the tables)
from woodshed.hosted.db.session import make_engine, migrate

TABLES = {
    "users", "oauth_states", "auth_sessions", "pairing_codes", "audio_blobs", "songs",
    "setlists", "setlist_members", "setlist_entries", "setlist_invites", "setlist_changes",
    "sections", "user_song_settings", "user_entry_overrides", "cues", "reps",
    "agent_devices", "cache_entries", "purge_grants", "fret_answers",
}


@pytest.fixture
def engine():
    eng = make_engine()
    migrate(eng)
    return eng


@pytest.fixture
def conn(engine):
    with engine.begin() as c:
        for uid in ("A", "B"):
            c.execute(text("INSERT INTO users(id, google_sub, email) VALUES (:i, :i, :i)"),
                      {"i": uid})
            c.execute(text("INSERT INTO songs(id, owner_id, title) VALUES (:s, :u, 't')"),
                      {"s": f"song{uid}", "u": uid})
        c.execute(text("INSERT INTO setlists(id, owner_id, name) VALUES ('L', 'A', 'n')"))
        yield c


def _rep(conn, rid: str, uid: str) -> None:
    conn.execute(
        text("INSERT INTO reps(id, user_id, song_id, section_key, t, speed, semitones, pass, "
             "clean) VALUES (:id, :u, :s, 'k', '2026-01-01T00:00:00Z', 50, 0, 1, 1)"),
        {"id": rid, "u": uid, "s": f"song{uid}"},
    )


def _change(conn, actor: str) -> None:
    conn.execute(
        text("INSERT INTO setlist_changes(setlist_id, version, actor_id, kind) "
             "VALUES ('L', 1, :a, 'renamed')"),
        {"a": actor},
    )


def _refused(conn, sql: str, table: str) -> None:
    with pytest.raises((DatabaseError, IntegrityError), match=f"{table} is append-only"):
        with conn.begin_nested():
            conn.execute(text(sql))


def test_migration_builds_every_table(engine) -> None:
    with engine.connect() as c:
        names = {r[0] for r in c.execute(text(
            "SELECT name FROM sqlite_master WHERE type='table'"))}
    assert TABLES <= names


def test_models_and_migration_agree_on_columns(engine) -> None:
    with engine.connect() as c:
        for table in SQLModel.metadata.sorted_tables:
            cols = {r[1] for r in c.execute(text(f"PRAGMA table_info({table.name})"))}
            assert cols == {col.name for col in table.columns}, table.name
    assert {t.name for t in SQLModel.metadata.sorted_tables} == TABLES


def test_reps_update_and_delete_are_refused(conn) -> None:
    _rep(conn, "r1", "A")
    _refused(conn, "UPDATE reps SET speed = 9", "reps")
    _refused(conn, "DELETE FROM reps", "reps")


def test_setlist_changes_update_and_delete_are_refused(conn) -> None:
    _change(conn, "A")
    _refused(conn, "UPDATE setlist_changes SET version = 9", "setlist_changes")
    _refused(conn, "DELETE FROM setlist_changes", "setlist_changes")


def test_purge_grant_deletes_only_that_users_rows(conn) -> None:
    for rid, uid in (("ra", "A"), ("rb", "B")):
        _rep(conn, rid, uid)
        _change(conn, uid)
    conn.execute(text("INSERT INTO purge_grants(user_id) VALUES ('A')"))
    conn.execute(text("DELETE FROM reps WHERE user_id='A'"))
    conn.execute(text("DELETE FROM setlist_changes WHERE actor_id='A'"))
    conn.execute(text("DELETE FROM purge_grants WHERE user_id='A'"))
    assert [r[0] for r in conn.execute(text("SELECT id FROM reps"))] == ["rb"]
    assert conn.execute(text("SELECT count(*) FROM setlist_changes")).scalar() == 1
    # B holds no grant, and A's (re-issued) grant does not cover B.
    conn.execute(text("INSERT INTO purge_grants(user_id) VALUES ('A')"))
    _refused(conn, "DELETE FROM reps WHERE user_id='B'", "reps")
    _refused(conn, "DELETE FROM setlist_changes WHERE actor_id='B'", "setlist_changes")


def test_a_grant_never_permits_update(conn) -> None:
    _rep(conn, "r1", "A")
    conn.execute(text("INSERT INTO purge_grants(user_id) VALUES ('A')"))
    _refused(conn, "UPDATE reps SET speed = 9 WHERE user_id='A'", "reps")


def _entry(conn, eid: str, removed: str | None = None, shift=None) -> None:
    conn.execute(
        text("INSERT INTO setlist_entries(id, setlist_id, song_id, position, default_shift, "
             "added_by, removed_at) VALUES (:id, 'L', 'songA', 0, :sh, 'A', :rm)"),
        {"id": eid, "sh": shift, "rm": removed},
    )


def test_second_live_entry_for_a_song_is_refused(engine, conn) -> None:
    _entry(conn, "e1")
    with pytest.raises(IntegrityError):
        with conn.begin_nested():
            _entry(conn, "e2")


def test_a_removed_entry_does_not_block_re_adding(conn) -> None:
    _entry(conn, "e1", removed="2026-01-01T00:00:00Z")
    _entry(conn, "e2")
    _entry(conn, "e3", removed="2026-01-02T00:00:00Z")


def test_shift_check_rejects_7_and_accepts_6(conn) -> None:
    _entry(conn, "ok", removed="x", shift=6)
    _entry(conn, "ok0", removed="x", shift=-6)
    with pytest.raises(IntegrityError):
        with conn.begin_nested():
            _entry(conn, "bad", removed="x", shift=7)


def test_section_span_check(conn) -> None:
    with pytest.raises(IntegrityError):
        with conn.begin_nested():
            conn.execute(text(
                "INSERT INTO sections(id, user_id, song_id, key, name, start_s, end_s) "
                "VALUES ('s', 'A', 'songA', 'k', 'n', 5, 5)"))


def test_foreign_keys_are_enforced(conn) -> None:
    with pytest.raises(IntegrityError):
        with conn.begin_nested():
            conn.execute(text("INSERT INTO songs(id, owner_id, title) VALUES ('x', 'nobody', 't')"))


def test_session_pragmas(tmp_path) -> None:
    eng = make_engine(tmp_path / "practice.db")
    with eng.connect() as c:
        assert c.execute(text("PRAGMA foreign_keys")).scalar() == 1
        assert c.execute(text("PRAGMA busy_timeout")).scalar() == 5000
        assert c.execute(text("PRAGMA journal_mode")).scalar() == "wal"


def test_upgrade_head_is_idempotent_on_a_file(tmp_path) -> None:
    path = tmp_path / "sub" / "practice.db"
    eng = make_engine(path)
    migrate(eng)
    migrate(eng)
    raw = sqlite3.connect(path)
    try:
        assert raw.execute("SELECT version_num FROM alembic_version").fetchall() == [
            ("0005_fret_answers_instrument",)]
        n = raw.execute("SELECT count(*) FROM sqlite_master WHERE type='trigger'").fetchone()[0]
        assert n == 6  # update and delete, on reps, setlist_changes and fret_answers
    finally:
        raw.close()


def test_0002_keeps_every_existing_rep_and_the_append_only_triggers(tmp_path) -> None:
    """Production's first schema change touches the one irreplaceable table: upgrading a 0001
    database with reps in it must leave each row as it was (rewind_to NULL) and the triggers
    still refusing UPDATE and DELETE."""
    from alembic import command
    from alembic.config import Config

    from woodshed.hosted.db.session import MIGRATIONS_DIR

    path = tmp_path / "practice.db"
    eng = make_engine(path)
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
    with eng.begin() as c:
        cfg.attributes["connection"] = c
        command.upgrade(cfg, "0001_initial")
    with eng.begin() as c:
        c.execute(text("INSERT INTO users (id, google_sub, email) VALUES ('u1', 'g1', 'a@x')"))
        c.execute(text("INSERT INTO songs (id, owner_id, title) VALUES ('s1', 'u1', 'Song')"))
        c.execute(text("INSERT INTO reps (id, user_id, song_id, section_key, t, speed, clean, "
                       "loop_s) VALUES ('r1', 'u1', 's1', 'solo', '2026-12-01T10:00:00Z', 65, 1, "
                       "12.5)"))
    migrate(eng)
    raw = sqlite3.connect(path)
    try:
        row = raw.execute("SELECT id, speed, pass, clean, loop_s, retracted, rewind_to "
                          "FROM reps").fetchall()
        assert row == [("r1", 65.0, 1, 1, 12.5, 0, None)]
        for sql in ("UPDATE reps SET speed = 1", "DELETE FROM reps"):
            with pytest.raises(sqlite3.DatabaseError):
                raw.execute(sql)
    finally:
        raw.close()


def test_0005_makes_every_earlier_answer_a_guitar_one(tmp_path) -> None:
    from alembic import command
    from alembic.config import Config

    from woodshed.hosted.db.session import MIGRATIONS_DIR

    path = tmp_path / "practice.db"
    eng = make_engine(path)
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
    with eng.begin() as c:
        cfg.attributes["connection"] = c
        command.upgrade(cfg, "0004_fret_answers")
    with eng.begin() as c:
        c.execute(text("INSERT INTO users (id, google_sub, email) VALUES ('u1', 'g1', 'a@x')"))
        c.execute(text("INSERT INTO fret_answers (id, user_id, round_id, t, string, fret, seconds,"
                       " source) VALUES ('a1', 'u1', 'r', '2026-12-26T10:00:00Z', 3, 2, 1.2, "
                       "'mic')"))
    migrate(eng)
    raw = sqlite3.connect(path)
    try:
        assert raw.execute("SELECT id, seconds, instrument FROM fret_answers").fetchall() == [
            ("a1", 1.2, "guitar")]
        with pytest.raises(sqlite3.DatabaseError):
            raw.execute("UPDATE fret_answers SET instrument = 'bass4'")
    finally:
        raw.close()
