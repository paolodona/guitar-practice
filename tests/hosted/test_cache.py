"""docs/09 task 4.3: LRU eviction, reconcile, the throttled access bump, `/me/storage`.
A temp dir and hand-made rows; time is injected, never slept."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlmodel import Session, select

from woodshed.hosted.db.models import AudioBlob, CacheEntry, Song
from woodshed.hosted.storage import cache

SHA = "ab" * 32
NOW = datetime(2026, 12, 21, 12, 0, 0, tzinfo=UTC)


def iso(minutes_ago: float) -> str:
    return (NOW - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


@pytest.fixture
def db(engine):
    with Session(engine) as session:
        session.add(AudioBlob(sha256=SHA, bytes=10, ext="wav"))
        session.commit()
        yield session


def add(db, tmp_path, key, size, minutes_ago, kind="render", ext="flac", write=True):
    rel = f"cache/{'renders' if kind == 'render' else kind}/{key}.{ext}"
    path = tmp_path / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    if write:
        path.write_bytes(b"x" * size)
    db.add(CacheEntry(key=key, kind=kind, blob_sha256=SHA, rel_path=rel, bytes=size,
                      last_access_at=iso(minutes_ago)))
    db.commit()
    return path


def keys(db):
    return sorted(row.key for row in db.exec(select(CacheEntry)))


# eviction -----------------------------------------------------------------------------------


def test_evicts_least_recently_accessed_first_and_stops_at_the_cap(db, tmp_path):
    paths = [add(db, tmp_path, k, 100, ago) for k, ago in
             [("newest", 60), ("oldest", 600), ("middle", 300), ("older", 400)]]
    gone = cache.evict(db, tmp_path, cap_bytes=250, now=NOW)
    assert gone == ["oldest", "older"]  # 400 -> 200 <= 250: stop; "middle" survives
    assert keys(db) == ["middle", "newest"]
    assert [p.exists() for p in paths] == [True, False, True, False]


def test_nothing_is_evicted_at_or_under_the_cap(db, tmp_path):
    add(db, tmp_path, "a", 100, 600)
    add(db, tmp_path, "b", 100, 700)
    assert cache.evict(db, tmp_path, cap_bytes=200, now=NOW) == []
    assert keys(db) == ["a", "b"]


def test_never_evicts_keep_even_when_it_is_the_oldest(db, tmp_path):
    add(db, tmp_path, "mine", 100, 9999)
    add(db, tmp_path, "other", 100, 100)
    gone = cache.evict(db, tmp_path, cap_bytes=0, now=NOW, keep=["mine"])
    assert gone == ["other"]
    assert keys(db) == ["mine"]


def test_never_evicts_anything_accessed_in_the_last_ten_minutes(db, tmp_path):
    fresh = add(db, tmp_path, "fresh", 100, 9.9)
    edge = add(db, tmp_path, "edge", 100, 10)
    add(db, tmp_path, "old", 100, 120)
    gone = cache.evict(db, tmp_path, cap_bytes=0, now=NOW)
    assert gone == ["old", "edge"]  # exactly ten minutes ago is no longer "recent"
    assert fresh.exists() and not edge.exists()
    assert keys(db) == ["fresh"]


def test_the_file_is_deleted_before_its_row(db, tmp_path, monkeypatch):
    path = add(db, tmp_path, "k", 100, 600)
    seen = []
    real = cache.Path.unlink

    def spy(self, *a, **k):
        seen.append(("file", self == path, db.get(CacheEntry, "k") is not None))
        return real(self, *a, **k)

    monkeypatch.setattr(cache.Path, "unlink", spy)
    cache.evict(db, tmp_path, cap_bytes=0, now=NOW)
    assert seen == [("file", True, True)]  # the row still existed when the file went
    assert keys(db) == []


def test_a_file_already_gone_still_loses_its_row(db, tmp_path):
    add(db, tmp_path, "ghost", 100, 600, write=False)
    assert cache.evict(db, tmp_path, cap_bytes=0, now=NOW) == ["ghost"]
    assert keys(db) == []


def test_every_kind_counts_toward_the_cap(db, tmp_path):
    add(db, tmp_path, "r", 100, 600)
    add(db, tmp_path, "proxy:x", 100, 500, kind="proxy", ext="opus")
    add(db, tmp_path, "peaks:x", 100, 400, kind="peaks", ext="json")
    assert cache.total_bytes(db) == 300
    assert cache.evict(db, tmp_path, cap_bytes=100, now=NOW) == ["r", "proxy:x"]


# access bump --------------------------------------------------------------------------------


def test_touch_is_throttled_to_once_an_hour(db, tmp_path):
    add(db, tmp_path, "k", 1, 30)
    assert cache.touch(db, "k", now=NOW) is False  # 30 min ago: bumped less than an hour back
    assert db.get(CacheEntry, "k").last_access_at == iso(30)
    db.expire_all()
    add(db, tmp_path, "old", 1, 61)
    assert cache.touch(db, "old", now=NOW) is True
    db.expire_all()
    assert db.get(CacheEntry, "old").last_access_at == iso(0)


def test_touch_of_an_unknown_key_is_a_quiet_no(db):
    assert cache.touch(db, "nope", now=NOW) is False


# reconcile ----------------------------------------------------------------------------------


def test_reconcile_removes_files_without_rows_and_rows_without_files(db, tmp_path):
    kept = add(db, tmp_path, "kept", 5, 60)
    add(db, tmp_path, "rowonly", 5, 60, write=False)
    stray = tmp_path / "cache" / "renders" / "stray.flac"
    stray.write_bytes(b"x")
    stray_peaks = tmp_path / "cache" / "peaks" / "zzz.json"
    stray_peaks.parent.mkdir(parents=True)
    stray_peaks.write_bytes(b"{}")
    report = cache.reconcile(db, tmp_path)
    assert report == cache.Reconciled(files_removed=2, rows_removed=1)
    assert keys(db) == ["kept"]
    assert kept.exists() and not stray.exists() and not stray_peaks.exists()


def test_reconcile_leaves_fresh_part_files_alone_but_not_old_ones(db, tmp_path):
    import os
    import time

    renders = tmp_path / "cache" / "renders"
    renders.mkdir(parents=True)
    fresh, old = renders / ".a.part", renders / ".b.part"
    fresh.write_bytes(b"x")
    old.write_bytes(b"x")
    os.utime(old, (time.time() - 7200, time.time() - 7200))
    cache.reconcile(db, tmp_path)
    assert fresh.exists() and not old.exists()


def test_reconcile_never_touches_blobs_or_anything_outside_cache(db, tmp_path):
    blob = tmp_path / "blobs" / "ab" / SHA
    blob.parent.mkdir(parents=True)
    blob.write_bytes(b"audio")
    note = tmp_path / "practice.db-notes"
    note.write_bytes(b"x")
    cache.reconcile(db, tmp_path)
    assert blob.exists() and note.exists()


def test_reconcile_on_a_data_dir_with_no_cache_yet(db, tmp_path):
    assert cache.reconcile(db, tmp_path) == cache.Reconciled(0, 0)


# /me/storage --------------------------------------------------------------------------------


def test_cap_bytes_comes_from_gigabytes():
    assert cache.cap_bytes(6) == 6 * 1024**3
    assert cache.cap_bytes(0.5) == 512 * 1024**2


def test_me_storage_reports_the_users_blob_bytes_against_quota_and_the_cache(
        client, engine, login, tmp_path):
    ada, _ = login(client, "ada@example.com")
    bo, _ = login(client, "bo@example.com")
    login(client, "ada@example.com")  # the cookie is the last login: back to ada
    with Session(engine) as db:
        db.add(AudioBlob(sha256=SHA, bytes=700, ext="wav"))
        db.add(AudioBlob(sha256="cd" * 32, bytes=300, ext="wav"))
        db.add(AudioBlob(sha256="ef" * 32, bytes=9999, ext="wav"))
        db.flush()
        # ada holds SHA twice (counted once: distinct blobs) and cd; bo holds the 9999 one
        db.add(Song(owner_id=ada, title="a", blob_sha256=SHA))
        db.add(Song(owner_id=ada, title="a2", blob_sha256=SHA))
        db.add(Song(owner_id=ada, title="b", blob_sha256="cd" * 32))
        db.add(Song(owner_id=bo, title="c", blob_sha256="ef" * 32))
        db.commit()
        add(db, tmp_path, "r1", 40, 60)
        add(db, tmp_path, "p1", 2, 60, kind="proxy", ext="opus")
    body = client.get("/api/v1/me/storage").json()
    assert body["used_bytes"] == 1000
    assert body["quota_bytes"] == 1073741824
    assert body["blob_count"] == 2
    assert body["cache_bytes"] == 42
    assert body["cache_cap_bytes"] == cache.cap_bytes(6)
    assert body["cache_by_kind"] == {"render": 40, "proxy": 2}


def test_me_storage_needs_a_session(client):
    assert client.get("/api/v1/me/storage").status_code == 401
