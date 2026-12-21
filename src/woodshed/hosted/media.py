"""Serving audio, and the derived files beside it (docs/09 sections 3.1 and 5.4, task 2.7).

* `parse_byte_range` and `serve_file`: Range-served, streamed in chunks (a 90 MB original
  must not be read into memory per request).
* `cache_control`: `private, max-age=31536000, immutable` exactly when the request's `?v=`
  names the blob (its first 8 hex), and `no-store` otherwise -- a URL that does not carry
  the content's name cannot promise the content never changes. `private` keeps a CDN from
  caching one user's audio for another.
* `ensure_proxy` / `ensure_peaks` / `ensure_beats`: lazily built, content-addressed files
  under `<data>/cache/`, each with a `cache_entries` row. They are always safe to delete.
  The decoders (`decode_mono`, `encode_proxy`) are module attributes so tests, and later
  the job queue, can replace them; the heavy imports stay inside them.
"""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Iterator
from pathlib import Path
from uuid import uuid4

import numpy as np
from fastapi import Response
from fastapi.responses import StreamingResponse
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session

from woodshed import beats as beats_module
from woodshed import peaks as peaks_module
from woodshed.errors import WoodshedError
from woodshed.manifest import Section, Song
from woodshed.tools import locate_tool

from .db.models import CacheEntry
from .errors import ApiError

IMMUTABLE = "private, max-age=31536000, immutable"
NO_STORE = "no-store"
CHUNK = 1024 * 1024
PEAK_LEVELS = (1024, 4096, 16384)


def parse_byte_range(header: str, size: int):
    """``(start, stop)`` for a ``Range:`` header over a *size*-byte file.

    Lifted verbatim from rambass-live/src/rambass/console.py:58.

    ``None`` means "no usable range, send the whole thing" -- which RFC 9110
    requires for a header this cannot parse, rather than an error: a clip that
    refuses to serve is a clip that does not play at all. ``()`` means the
    range is well formed but unsatisfiable, which *is* an error (416), because
    that is the answer a player needs in order to correct itself.

    Only the single-range forms a media element actually sends: ``bytes=N-M``,
    ``bytes=N-`` to resume, and ``bytes=-N`` for a trailer.
    """
    units, _, spec = (header or "").partition("=")
    if units.strip().lower() != "bytes" or "," in spec:
        return None
    first, sep, last = spec.strip().partition("-")
    if not sep:
        return None
    try:
        if not first:
            if not last:
                return None
            start, stop = max(0, size - int(last)), size
        else:
            start = int(first)
            stop = size if not last else min(size, int(last) + 1)
    except ValueError:
        return None
    if start >= size:
        return ()          # well formed, past the end: 416
    if stop <= start:
        return None        # e.g. bytes=5-2 -- nonsense, so ignore it
    return start, stop


def cache_control(v: str | None, sha256: str) -> str:
    return IMMUTABLE if v is not None and v == sha256[:8] else NO_STORE


def _chunks(path: Path, start: int, stop: int) -> Iterator[bytes]:
    with path.open("rb") as handle:
        handle.seek(start)
        left = stop - start
        while left > 0:
            data = handle.read(min(CHUNK, left))
            if not data:
                break
            left -= len(data)
            yield data


def serve_file(path: Path, content_type: str, range_header: str | None, cache: str) -> Response:
    """200 whole, 206 for a usable Range, 416 for an unsatisfiable one."""
    try:
        size = path.stat().st_size
    except OSError:
        raise ApiError(404, "not_found") from None
    wanted = parse_byte_range(range_header or "", size)
    if wanted == ():
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}",
                                                  "Cache-Control": NO_STORE})
    start, stop = wanted or (0, size)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": cache,
               "Content-Length": str(stop - start)}
    if wanted:
        headers["Content-Range"] = f"bytes {start}-{stop - 1}/{size}"
    return StreamingResponse(_chunks(path, start, stop), status_code=206 if wanted else 200,
                             media_type=content_type, headers=headers)


# derived files -----------------------------------------------------------------------------


def decode_mono(path: Path, sample_rate: int, *, start_s: float | None = None,
                duration_s: float | None = None) -> tuple[np.ndarray, int]:
    """Decode (a span of) an audio file to mono float32 through ffmpeg."""
    from woodshed.analyze import load_mono_audio

    return load_mono_audio(path, sample_rate, start_s=start_s, duration_s=duration_s)


def encode_proxy(src: Path, dest: Path) -> None:
    """The whole recording as Opus 160 kbps stereo 48 kHz in Ogg (docs/09 section 5.1)."""
    ffmpeg = locate_tool("ffmpeg").path
    done = subprocess.run(
        [ffmpeg, "-v", "error", "-nostdin", "-y", "-i", str(src), "-vn", "-ac", "2", "-ar",
         "48000", "-c:a", "libopus", "-b:a", "160k", "-vbr", "on", "-f", "ogg", str(dest)],
        capture_output=True, check=False)
    if done.returncode != 0:
        tail = done.stderr.decode("utf-8", "replace").strip().splitlines()[-4:]
        raise WoodshedError("ffmpeg could not encode the proxy: " + " | ".join(tail))


def _register(db: Session, key: str, kind: str, sha256: str, data_dir: Path, path: Path) -> None:
    """Index a cache file. Idempotent AND race-safe: the render worker and a request that finds
    the finished file on disk both register it, each having seen "no row yet", and the loser
    of the insert must not fail a render that worked."""
    if db.get(CacheEntry, key) is not None:
        return
    db.add(CacheEntry(key=key, kind=kind, blob_sha256=sha256,
                      rel_path=path.relative_to(data_dir).as_posix(),
                      bytes=path.stat().st_size))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()  # another thread indexed the same key first: same file, same row
        if db.get(CacheEntry, key) is None:
            raise  # not the race we expected (e.g. a missing blob): do not hide it


def _publish(dest: Path, write) -> None:
    """Build into a temp file beside `dest`, then rename: a reader never sees half a file."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f".{dest.name}.{uuid4().hex}.part")
    try:
        write(tmp)
        os.replace(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)


def _unavailable(exc: WoodshedError) -> ApiError:
    return ApiError(503, "unavailable", detail=str(exc))


def ensure_proxy(db: Session, data_dir: Path, sha256: str, source: Path) -> Path:
    dest = data_dir / "cache" / "proxy" / f"{sha256}.opus"
    if not dest.is_file():
        try:
            _publish(dest, lambda tmp: encode_proxy(source, tmp))
        except WoodshedError as exc:
            raise _unavailable(exc) from exc
    _register(db, f"proxy:{sha256}", "proxy", sha256, data_dir, dest)
    return dest


def ensure_peaks(db: Session, data_dir: Path, sha256: str, source: Path) -> dict[str, list]:
    """`{"1024": [[min, max], ...], "4096": ..., "16384": ...}`, decoded once."""
    dest = data_dir / "cache" / "peaks" / f"{sha256}.json"
    if dest.is_file():
        try:
            return json.loads(dest.read_text(encoding="utf-8"))
        except ValueError:
            pass  # a damaged cache file is rebuilt, never served
    try:
        samples, rate = decode_mono(source, 22050)
    except WoodshedError as exc:
        raise _unavailable(exc) from exc
    levels = peaks_module.multi_resolution(samples, rate, PEAK_LEVELS)
    data = {str(level): [list(pair) for pair in peaks] for level, peaks in levels.items()}
    _publish(dest, lambda tmp: tmp.write_text(json.dumps(data), encoding="utf-8"))
    _register(db, f"peaks:{sha256}", "peaks", sha256, data_dir, dest)
    return data


def ensure_beats(db: Session, data_dir: Path, sha256: str, source: Path, song: Song,
                 section: Section) -> dict:
    """Where *section*'s beats are, in SOURCE seconds -- the same fit `beats.section_beats`
    serves from the repo, cached by (blob, span, prior) instead of by song directory."""
    fp = beats_module.beats_fingerprint(song, section)
    key = f"{sha256[:16]}-{fp}"
    dest = data_dir / "cache" / "beats" / f"{key}.json"
    if dest.is_file():
        try:
            return json.loads(dest.read_text(encoding="utf-8"))
        except ValueError:
            pass
    start_s, duration_s = beats_module.analysis_span(song, section)
    try:
        samples, rate = decode_mono(source, beats_module.SAMPLE_RATE, start_s=start_s,
                                    duration_s=duration_s if duration_s > 0 else None)
        payload = beats_module.fit_span(samples, rate, start_s=start_s,
                                        bpm_prior=song.tempo.bpm, section_id=section.id,
                                        duration_s=duration_s if duration_s > 0 else None)
    except WoodshedError as exc:
        raise _unavailable(exc) from exc
    _publish(dest, lambda tmp: tmp.write_text(json.dumps(payload), encoding="utf-8"))
    _register(db, f"beats:{key}", "beats", sha256, data_dir, dest)
    return payload
