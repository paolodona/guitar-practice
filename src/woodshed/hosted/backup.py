"""Database snapshots (docs/09 section 3.1): one gzipped SQLite online backup per night, named
`practice-YYYYMMDD.db.gz`, the newest `KEEP` kept. Lifted from discorso's `services/backup.py`.

The online backup API is used, not a file copy: a WAL database is not consistent on disk while the
server writes to it. Audio is not copied here (it is the blob store's job, docs/09 section 3.1).
Pure stdlib: no settings, no clock, so the caller decides the directory, the day and the keep count.
The server takes these itself (`app.py`); there is no cron job to forget.
"""

from __future__ import annotations

import gzip
import shutil
import sqlite3
from dataclasses import dataclass
from pathlib import Path

PREFIX = "practice-"
SUFFIX = ".db.gz"
KEEP = 14


@dataclass
class Snapshot:
    path: Path
    day: str  # YYYYMMDD
    size: int


def list_snapshots(backup_dir: Path) -> list[Snapshot]:
    """Newest first. Files that do not match `practice-YYYYMMDD.db.gz` are ignored."""
    if not backup_dir.is_dir():
        return []
    found = []
    for path in backup_dir.glob(f"{PREFIX}*{SUFFIX}"):
        day = path.name.removeprefix(PREFIX).removesuffix(SUFFIX)
        if len(day) == 8 and day.isdigit():
            found.append(Snapshot(path=path, day=day, size=path.stat().st_size))
    return sorted(found, key=lambda s: s.day, reverse=True)


def nightly(db_file: Path, backup_dir: Path, day: str, keep: int = KEEP) -> Snapshot | None:
    """Today's snapshot unless it is already there. The server calls this at start and hourly,
    so a night the machine was off is made up as soon as it is back."""
    if any(s.day == day for s in list_snapshots(backup_dir)):
        return None
    return take_snapshot(db_file, backup_dir, day, keep)


def take_snapshot(db_file: Path, backup_dir: Path, day: str, keep: int = KEEP) -> Snapshot:
    """Online backup of `db_file` (safe while the server writes), gzipped, then prune to `keep`."""
    backup_dir.mkdir(parents=True, exist_ok=True)
    target = backup_dir / f"{PREFIX}{day}{SUFFIX}"
    raw = backup_dir / f".{PREFIX}{day}.db.tmp"
    partial = backup_dir / f".{PREFIX}{day}{SUFFIX}.tmp"
    try:
        source = sqlite3.connect(f"file:{db_file.as_posix()}?mode=ro", uri=True)
        dest = sqlite3.connect(raw)
        try:
            source.backup(dest)
        finally:
            dest.close()
            source.close()
        with raw.open("rb") as src, gzip.open(partial, "wb", compresslevel=6) as out:
            shutil.copyfileobj(src, out)
        partial.replace(target)
    finally:
        raw.unlink(missing_ok=True)
        partial.unlink(missing_ok=True)
    for old in list_snapshots(backup_dir)[max(keep, 1) :]:
        old.path.unlink(missing_ok=True)
    return Snapshot(path=target, day=day, size=target.stat().st_size)
