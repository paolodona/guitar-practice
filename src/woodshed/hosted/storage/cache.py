"""The derived-file cache: LRU eviction, reconcile, the throttled access bump and the numbers
behind `/me/storage` (docs/09 section 5.4, task 4.3).

`cache_entries` is the index; renders, proxies, peaks and beats are all `kind`s of the same
table and sit under the same cap. Everything here is safe to lose: a deleted entry is rebuilt
on the next request.

* `evict` deletes in `last_access_at` order until the total is at or under the cap. It never
  deletes a `keep` key (the file just made) or anything accessed in the last 10 minutes
  (somebody is probably about to hear it), and it deletes the *file first, then its row* -- a
  crash between the two leaves a row without a file, which `reconcile` and the 404 path
  already tolerate, rather than a file nothing can find.
* `touch` bumps `last_access_at` at most once an hour per key, so serving a read is not a write.
* `reconcile` (startup) removes files under `cache/` that have no row and rows that have no
  file. It looks only under `cache/`; blobs and the database are never its business.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy import func
from sqlmodel import Session, select

from ..db.models import CacheEntry, User
from .blobs import used_bytes

GRACE = timedelta(minutes=10)
TOUCH_EVERY = timedelta(hours=1)
STALE_PART_S = 3600
FMT = "%Y-%m-%dT%H:%M:%SZ"
CACHE_DIRS = ("renders", "proxy", "peaks", "beats")


def cap_bytes(gigabytes: float) -> int:
    return int(gigabytes * 1024**3)


def _parse(stamp: str) -> datetime:
    return datetime.strptime(stamp, FMT).replace(tzinfo=UTC)


def total_bytes(db: Session) -> int:
    return int(db.exec(select(func.coalesce(func.sum(CacheEntry.bytes), 0))).one())


def touch(db: Session, key: str, *, now: datetime | None = None) -> bool:
    """Record that *key* was just served. True only when it wrote (at most once an hour)."""
    now = now or datetime.now(UTC)
    entry = db.get(CacheEntry, key)
    if entry is None or now - _parse(entry.last_access_at) < TOUCH_EVERY:
        return False
    entry.last_access_at = now.strftime(FMT)
    db.add(entry)
    db.commit()
    return True


def evict(db: Session, data_dir: Path, cap_bytes: int, *, keep: tuple[str, ...] | list[str] = (),
          now: datetime | None = None) -> list[str]:
    """Delete least-recently-accessed entries until the total is within *cap_bytes*.
    Returns the evicted keys in the order they went."""
    now = now or datetime.now(UTC)
    total = total_bytes(db)
    if total <= cap_bytes:
        return []
    protected = set(keep)
    evicted: list[str] = []
    entries = db.exec(select(CacheEntry).order_by(CacheEntry.last_access_at,
                                                  CacheEntry.created_at, CacheEntry.key)).all()
    for entry in entries:
        if total <= cap_bytes:
            break
        if entry.key in protected or now - _parse(entry.last_access_at) < GRACE:
            continue
        (data_dir / entry.rel_path).unlink(missing_ok=True)
        total -= entry.bytes
        evicted.append(entry.key)
        db.delete(entry)
        db.commit()
    return evicted


@dataclass(frozen=True)
class Reconciled:
    files_removed: int
    rows_removed: int


def reconcile(db: Session, data_dir: Path) -> Reconciled:
    """Make `cache/` and `cache_entries` agree, deleting whichever side is the orphan."""
    rows_removed = 0
    known: set[str] = set()
    for entry in db.exec(select(CacheEntry)).all():
        if (data_dir / entry.rel_path).is_file():
            known.add(entry.rel_path)
        else:
            db.delete(entry)
            rows_removed += 1
    db.commit()

    files_removed = 0
    cutoff = time.time() - STALE_PART_S
    for sub in CACHE_DIRS:
        folder = data_dir / "cache" / sub
        if not folder.is_dir():
            continue
        for path in folder.iterdir():
            if not path.is_file() or path.relative_to(data_dir).as_posix() in known:
                continue
            if path.name.endswith(".part") and path.stat().st_mtime > cutoff:
                continue  # a build in flight, not an orphan (yet)
            path.unlink(missing_ok=True)
            files_removed += 1
    return Reconciled(files_removed, rows_removed)


def storage_report(db: Session, user: User, *, cache_cap_gb: float) -> dict:
    """`/me/storage`: this user's distinct-blob bytes against their quota, and the cache."""
    from sqlalchemy import text

    blob_count = db.exec(text(  # type: ignore[call-overload]
        "SELECT COUNT(DISTINCT blob_sha256) FROM songs WHERE owner_id = :u "
        "AND deleted_at IS NULL AND blob_sha256 IS NOT NULL"), params={"u": user.id}).one()[0]
    by_kind = {kind: int(size) for kind, size in db.exec(
        select(CacheEntry.kind, func.sum(CacheEntry.bytes)).group_by(CacheEntry.kind))}
    return {
        "used_bytes": used_bytes(db, user.id),
        "quota_bytes": user.upload_quota_bytes,
        "blob_count": int(blob_count),
        "cache_bytes": sum(by_kind.values()),
        "cache_cap_bytes": cap_bytes(cache_cap_gb),
        "cache_by_kind": by_kind,
    }
