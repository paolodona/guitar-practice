"""The content-addressed blob store (docs/09 sections 3.1, 3.3 and 5.4, task 1.6).

Uploads stream to `<data>/tmp` in 1 MiB chunks while being hashed, so memory stays
constant however large the file is (a 90 MB upload costs one chunk, not 90 MB). The
SERVER hashes what it receives: a client-supplied hash is never read, because "I already
have sha X, skip the upload" would let anyone who knows a hash fetch the audio. The
original bytes land untouched at `<data>/blobs/<sha[:2]>/<sha>` by an atomic rename (tmp
is on the same filesystem), or the temp file is discarded when the blob already exists.
The client's filename is used for a default TITLE only, never for a path.

Quota is the sum of DISTINCT blobs referenced by the user's own live songs, so dedup saves
disk but not quota (otherwise usage would leak who else owns a recording).
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import BinaryIO
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from woodshed.errors import WoodshedError
from woodshed.tools import locate_tool

from ..db.models import AudioBlob, Song, User, now_iso
from ..errors import ApiError

CHUNK = 1024 * 1024
_EXT_BY_FORMAT = {"mp3": "mp3", "flac": "flac", "wav": "wav", "ogg": "ogg", "mov": "m4a",
                  "aiff": "aiff", "matroska": "mka", "asf": "wma", "aac": "aac"}


class NotAudio(Exception):
    """The bytes are not an audio file (ffprobe failed, or there is no audio stream)."""


class ProbeUnavailable(Exception):
    """ffprobe could not be run on this machine."""


@dataclass
class AudioInfo:
    ext: str
    duration_s: float | None
    sample_rate: int | None
    channels: int | None


Probe = Callable[[Path], AudioInfo]


def probe_audio(path: Path) -> AudioInfo:
    """Ask ffprobe (a subprocess, never in-process) what `path` is."""
    try:
        exe = locate_tool("ffprobe").path
    except WoodshedError as exc:
        raise ProbeUnavailable(str(exc)) from exc
    try:
        done = subprocess.run(
            [exe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams",
             str(path)],
            capture_output=True, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ProbeUnavailable(f"ffprobe failed to run: {exc}") from exc
    if done.returncode != 0:
        raise NotAudio("ffprobe could not read the file")
    try:
        info = json.loads(done.stdout)
    except ValueError as exc:
        raise NotAudio("unreadable ffprobe output") from exc
    stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    if stream is None:
        raise NotAudio("no audio stream")
    fmt = info.get("format", {})
    first = str(fmt.get("format_name", "")).split(",")[0]
    ext = _EXT_BY_FORMAT.get(first) or "".join(c for c in first if c.isalnum()).lower() or "bin"

    def number(v, cast):
        try:
            return cast(v)
        except (TypeError, ValueError):
            return None

    return AudioInfo(
        ext=ext,
        duration_s=number(fmt.get("duration") or stream.get("duration"), float),
        sample_rate=number(stream.get("sample_rate"), int),
        channels=number(stream.get("channels"), int),
    )


def stage_upload(fileobj: BinaryIO, tmp_dir: Path, max_bytes: int) -> tuple[Path, str, int]:
    """Stream `fileobj` into `tmp_dir`, hashing as it goes. Returns (path, sha256, size).
    More than `max_bytes` is a 413, with the partial file removed."""
    tmp_dir.mkdir(parents=True, exist_ok=True)
    path = tmp_dir / f"{uuid4().hex}.part"
    digest = hashlib.sha256()
    size = 0
    try:
        with open(path, "wb") as out:
            while chunk := fileobj.read(CHUNK):
                size += len(chunk)
                if size > max_bytes:
                    raise ApiError(413, "too_large", max_bytes=max_bytes)
                digest.update(chunk)
                out.write(chunk)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return path, digest.hexdigest(), size


def blob_path(data_dir: Path, sha256: str) -> Path:
    return data_dir / "blobs" / sha256[:2] / sha256


def used_bytes(db: Session, user_id: str) -> int:
    """Distinct blobs referenced by this user's own live songs."""
    row = db.exec(text(  # type: ignore[call-overload]
        "SELECT COALESCE(SUM(bytes), 0) FROM audio_blobs WHERE sha256 IN "
        "(SELECT blob_sha256 FROM songs WHERE owner_id = :u AND deleted_at IS NULL "
        "AND blob_sha256 IS NOT NULL)"), params={"u": user_id}).one()
    return int(row[0])


def default_title(filename: str | None) -> str:
    """A title from an untrusted filename: its last path component, no extension."""
    name = (filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    return PurePosixPath(name).stem.strip()[:200] or "Untitled"


def ingest_upload(
    db: Session,
    user: User,
    fileobj: BinaryIO,
    *,
    data_dir: Path,
    max_bytes: int,
    probe: Probe,
    filename: str | None = None,
    title: str | None = None,
    artist: str | None = None,
    recording_tuning: str | None = None,
) -> tuple[Song, AudioBlob]:
    """Stream, hash, check quota, probe, store, and insert the `songs` row. Analysis is
    left `pending` on the blob row (the real queue arrives with task 4.2)."""
    tmp, sha, size = stage_upload(fileobj, data_dir / "tmp", max_bytes)
    try:
        blob = db.get(AudioBlob, sha)
        holds_it = db.exec(select(Song.id).where(
            Song.owner_id == user.id, Song.blob_sha256 == sha, Song.deleted_at == None  # noqa: E711
        )).first() is not None
        used = used_bytes(db, user.id)
        if not holds_it and used + size > user.upload_quota_bytes:
            raise ApiError(413, "quota", used=used, quota=user.upload_quota_bytes)
        info = None
        if blob is None:  # identical bytes were validated before; skip the probe
            try:
                info = probe(tmp)
            except NotAudio as exc:
                raise ApiError(415, "not_audio") from exc
            except ProbeUnavailable as exc:
                raise ApiError(503, "audio_check_unavailable") from exc
        final = blob_path(data_dir, sha)
        if final.exists():
            tmp.unlink(missing_ok=True)
        else:
            final.parent.mkdir(parents=True, exist_ok=True)
            os.replace(tmp, final)

        def new_song() -> Song:
            return Song(
                owner_id=user.id, blob_sha256=sha,
                title=(title or "").strip()[:200] or default_title(filename),
                artist=(artist or "").strip()[:200] or None,
                recording_tuning=(recording_tuning or "").strip()[:32] or None,
            )

        song = new_song()
        if blob is None:
            assert info is not None
            blob = AudioBlob(sha256=sha, bytes=size, ext=info.ext, duration_s=info.duration_s,
                             sample_rate=info.sample_rate, channels=info.channels,
                             analysis_state="pending", created_at=now_iso())
            db.add(blob)
        db.add(song)
        try:
            db.commit()
        except IntegrityError:  # a concurrent upload of the same bytes inserted the blob row
            db.rollback()
            blob = db.get(AudioBlob, sha)
            if blob is None:
                raise
            song = new_song()
            db.add(song)
            db.commit()
        db.refresh(song)
        db.refresh(blob)
        return song, blob
    finally:
        tmp.unlink(missing_ok=True)
