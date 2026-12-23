"""Database snapshots (docs/09 section 3.1, task 1.8): a gzipped SQLite online backup named
`practice-YYYYMMDD.db.gz`, the newest 14 kept. Lifted from discorso's `services/backup.py` and its
`tests/api/test_backup.py`, minus the app coupling."""

from __future__ import annotations

import gzip
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient

from woodshed.hosted.app import create_app
from woodshed.hosted.backup import KEEP, list_snapshots, nightly, take_snapshot
from woodshed.hosted.settings import Settings


def _make_db(path: Path, rows: int) -> Path:
    with sqlite3.connect(path) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE rep (id INTEGER PRIMARY KEY, note TEXT)")
        conn.executemany("INSERT INTO rep (note) VALUES (?)", [(f"r{i}",) for i in range(rows)])
        conn.commit()
    return path


def _counts(db: Path) -> dict[str, int]:
    with sqlite3.connect(db) as conn:
        tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")]
        return {t: conn.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in tables}


def _restore(snapshot: Path, target: Path) -> Path:
    target.write_bytes(gzip.decompress(snapshot.read_bytes()))
    return target


def test_snapshot_is_a_valid_copy_with_the_same_rows(tmp_path: Path) -> None:
    db = _make_db(tmp_path / "practice.db", rows=5)
    backups = tmp_path / "backups"
    snap = take_snapshot(db, backups, "20261201", keep=KEEP)
    assert snap.path == backups / "practice-20261201.db.gz"
    assert snap.size > 0
    restored = _restore(snap.path, tmp_path / "restored.db")
    with sqlite3.connect(restored) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert _counts(restored) == _counts(db) == {"rep": 5}


def test_snapshot_sees_rows_committed_while_the_writer_is_open(tmp_path: Path) -> None:
    db = _make_db(tmp_path / "practice.db", rows=1)
    writer = sqlite3.connect(db)  # stays open, as the server does
    try:
        writer.execute("INSERT INTO rep (note) VALUES ('live')")
        writer.commit()
        snap = take_snapshot(db, tmp_path / "backups", "20261202", keep=KEEP)
    finally:
        writer.close()
    assert _counts(_restore(snap.path, tmp_path / "restored.db")) == {"rep": 2}


def test_newest_14_are_kept_and_the_rest_are_removed(tmp_path: Path) -> None:
    db = _make_db(tmp_path / "practice.db", rows=1)
    backups = tmp_path / "backups"
    assert KEEP == 14
    for day in range(1, 17):  # sixteen nights
        take_snapshot(db, backups, f"202612{day:02d}", keep=KEEP)
    days = [s.day for s in list_snapshots(backups)]
    assert len(days) == 14
    assert days == [f"202612{d:02d}" for d in range(16, 2, -1)]  # newest first
    assert sorted(p.name for p in backups.iterdir()) == sorted(
        f"practice-202612{d:02d}.db.gz" for d in range(3, 17)
    )


def test_every_snapshot_is_valid_gzip(tmp_path: Path) -> None:
    db = _make_db(tmp_path / "practice.db", rows=3)
    backups = tmp_path / "backups"
    for day in ("20261201", "20261202"):
        take_snapshot(db, backups, day, keep=KEEP)
    for path in backups.iterdir():
        assert path.read_bytes()[:2] == b"\x1f\x8b", path.name  # gzip magic
        assert gzip.decompress(path.read_bytes())[:16] == b"SQLite format 3\x00"


def test_no_temporary_files_are_left_behind(tmp_path: Path) -> None:
    db = _make_db(tmp_path / "practice.db", rows=2)
    backups = tmp_path / "backups"
    take_snapshot(db, backups, "20261203", keep=KEEP)
    assert [p.name for p in backups.iterdir()] == ["practice-20261203.db.gz"]


def test_list_snapshots_ignores_other_files_and_a_missing_dir(tmp_path: Path) -> None:
    assert list_snapshots(tmp_path / "nowhere") == []
    backups = tmp_path / "backups"
    backups.mkdir()
    (backups / "backup.log").write_text("x")
    (backups / "practice-notadate.db.gz").write_bytes(b"x")
    db = _make_db(tmp_path / "practice.db", rows=1)
    take_snapshot(db, backups, "20261204", keep=KEEP)
    assert [s.day for s in list_snapshots(backups)] == ["20261204"]


# the server takes its own (2026-12-23: the cron job was never installed) ----------------------


def test_nightly_takes_one_snapshot_a_day(tmp_path: Path) -> None:
    db = _make_db(tmp_path / "practice.db", rows=1)
    backups = tmp_path / "backups"
    assert nightly(db, backups, "20261223").day == "20261223"
    assert nightly(db, backups, "20261223") is None, "today's is already there"
    assert nightly(db, backups, "20261224").day == "20261224"


def _app(tmp_path: Path, **kw) -> TestClient:
    return TestClient(create_app(Settings(_env_file=None, data_dir=tmp_path / "data", **kw)))


def test_starting_the_server_takes_todays_snapshot(tmp_path: Path) -> None:
    backups = tmp_path / "backups"
    with _app(tmp_path, backup_dir=backups) as client:
        body = client.get("/api/v1/health").json()
    (snap,) = list_snapshots(backups)
    assert body["backup"] == {"latest": snap.day}
    assert not any("backup" in p for p in body.get("problems", []))


def test_no_backup_dir_means_no_backups_and_nothing_said(tmp_path: Path) -> None:
    with _app(tmp_path) as client:
        assert "backup" not in client.get("/api/v1/health").json()


def test_a_failing_backup_is_reported_by_health_and_does_not_stop_the_server(
    tmp_path: Path,
) -> None:
    blocker = tmp_path / "not-a-folder"
    blocker.write_text("x")
    with _app(tmp_path, backup_dir=blocker) as client:
        res = client.get("/api/v1/health")
    body = res.json()
    assert res.status_code == 200 and body["ok"] is False
    assert any("backup" in p for p in body["problems"])
