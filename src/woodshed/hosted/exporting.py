"""`GET /export` (docs/09 section 4.3 and task 6.3): my data, as a zip in the repo layout.

    songs/<slug>/song.yaml
    setlists/<slug>.yaml
    practice/reps.jsonl
    practice/fretboard.jsonl   (only if I have used the fretboard trainer)

No audio (the originals are the user's own files, and a zip of them would be the server
handing back commercial recordings), no `cache/`, nothing of anyone else's: songs I own,
setlists I own, reps I wrote. The files load with the *unchanged* local loaders
(`manifest.load_song`, `load_setlist`, `ledger.read`), which is what the round-trip test
checks.

The documented differences from the repo the data came from (`tests/hosted/test_migrate_local.py`
asserts each one and nothing else):

* YAML comments are gone and keys are in model order (`save_song` never kept them either).
* Sections are written in `(start_s, -duration)` order, the order everything derives anyway.
* `recording.file` is `audio/<slug>.<ext>`, `duration_s` is the server's probe of the bytes, and
  `recording.sha256` is the blob's. A song with no audio exports `sha256: ""`, `duration_s: 0`.
* `patch_changes` are rebuilt from the `gx100` cues; extra, unknown keys on a `tempo`,
  `loudness` or `recording` block (the models allow them) do not survive the database.
* A setlist file is `setlists/<slugify(name)>.yaml`, and a bare-string entry is written as
  `{slug: ...}`. Per-entry tempo and gain defaults have no local field and are dropped. The
  shift written is MY effective stored choice: my override, else the entry default.
* A song's slug is its `legacy_slug` (the original, permanent one); a song made on the server
  gets `slugify(title)`, de-duplicated. Reps follow the same mapping and `setlist` follows the
  exported setlist slug (`null` for a setlist that is not mine to export).
* Reps come back in the order they were stored, one JSON line each, the same JSON
  `ledger.append` writes, but always LF-terminated (the local file is CRLF on Windows, because
  `ledger.append` writes in text mode). A rep's `setlist` tag that named no imported setlist
  (a file deleted before migrating) was dropped on import and comes back `null`.
* Soft-deleted songs (tombstones included) get no `song.yaml`, but their reps are exported
  under their slug, so the ledger stays whole.
"""

from __future__ import annotations

import io
import json
import zipfile

import yaml
from sqlalchemy import text
from sqlmodel import Session, select

from woodshed import ledger, manifest, sections
from woodshed.library import slugify

from . import domain
from .db import models

_EPOCH = (1980, 1, 1, 0, 0, 0)  # fixed, so two exports of the same data are the same bytes


def _unique(base: str, taken: set[str]) -> str:
    slug, n = base, 1
    while slug in taken:
        n += 1
        slug = f"{base}-{n}"
    taken.add(slug)
    return slug


def song_slugs(db: Session, user: models.User) -> dict[str, str]:
    """`song.id -> export slug` for every song I own, deleted ones included."""
    songs = list(db.exec(select(models.Song).where(models.Song.owner_id == user.id)
                         .order_by(models.Song.created_at, models.Song.id)))
    taken = {s.legacy_slug for s in songs if s.legacy_slug}
    out = {s.id: s.legacy_slug for s in songs if s.legacy_slug}
    for s in songs:
        if s.id not in out:
            out[s.id] = _unique(slugify(s.title) or "song", taken)
    return out


def _dump(model: manifest.Song | manifest.Setlist) -> str:
    return yaml.safe_dump(model.model_dump(mode="python", exclude_none=True), sort_keys=False,
                          allow_unicode=True, default_flow_style=False)


def _song_yaml(db: Session, user: models.User, song: models.Song, slug: str) -> str:
    blob = db.get(models.AudioBlob, song.blob_sha256) if song.blob_sha256 else None
    rows = list(db.exec(select(models.Section).where(
        models.Section.user_id == user.id, models.Section.song_id == song.id)))
    cues = list(db.exec(select(models.Cue).where(
        models.Cue.user_id == user.id, models.Cue.song_id == song.id)))
    settings = db.get(models.UserSongSettings, (user.id, song.id))
    built = domain.song_from_rows(song, sections=rows, settings=settings, cues=cues, blob=blob)
    # Built fresh: the adapter's `tuning_known` flag is an extra field the repo never had.
    recording = manifest.Recording(
        file=f"audio/{slug}.{blob.ext}" if blob else f"audio/{slug}.wav",
        sha256=built.recording.sha256, duration_s=built.recording.duration_s,
        tuning=built.recording.tuning, spotify_id=built.recording.spotify_id,
        source=built.recording.source)
    return _dump(built.model_copy(update={
        "slug": slug, "recording": recording,
        "sections": sections.order(built.sections)}))


def _setlists(
    db: Session, user: models.User, by_song: dict[str, str]
) -> tuple[dict[str, str], dict[str, str]]:
    """`({path: yaml}, {setlist.id: slug})` for each setlist I own."""
    out: dict[str, str] = {}
    slug_of: dict[str, str] = {}
    taken: set[str] = set()
    for sl in db.exec(select(models.Setlist).where(
            models.Setlist.owner_id == user.id, models.Setlist.deleted_at.is_(None))
            .order_by(models.Setlist.created_at, models.Setlist.id)):
        slug = _unique(slugify(sl.name) or "setlist", taken)
        slug_of[sl.id] = slug
        entries = []
        for e in db.exec(select(models.SetlistEntry).where(
                models.SetlistEntry.setlist_id == sl.id, models.SetlistEntry.removed_at.is_(None)
        ).order_by(models.SetlistEntry.position, models.SetlistEntry.added_at)):
            song = db.get(models.Song, e.song_id)
            if song is None or song.deleted_at is not None or song.id not in by_song:
                continue
            mine = db.get(models.UserEntryOverride, (user.id, sl.id, e.song_id))
            shift = mine.shift if mine is not None and mine.shift is not None else e.default_shift
            entries.append(manifest.SetlistEntry(slug=by_song[song.id], shift=shift))
        out[f"setlists/{slug}.yaml"] = _dump(manifest.Setlist(
            name=sl.name, tuning=sl.tuning or domain.PLACEHOLDER_TUNING,
            date=sl.date or None, venue=sl.venue or "", notes=sl.notes, songs=entries,
            runs_target=sl.runs_target))
    return out, slug_of


def _ledger(db: Session, user: models.User, by_song: dict[str, str],
            setlist_slug: dict[str, str]) -> str:
    rows = db.exec(select(models.Rep).where(models.Rep.user_id == user.id)
                   .order_by(models.Rep.received_at, text("reps.rowid")))
    lines = []
    for row in rows:
        rep = domain.rep_from_row(row)
        d = ledger._rep_to_dict(rep)  # the one serializer: the bytes `ledger.append` writes
        d["song"] = by_song.get(row.song_id, row.song_id)
        d["setlist"] = setlist_slug.get(row.setlist_id) if row.setlist_id else None
        lines.append(json.dumps(d, separators=(",", ":")))
    return "".join(f"{line}\n" for line in lines)


def _fret_answers(db: Session, user: models.User) -> str:
    rows = db.exec(select(models.FretAnswer).where(models.FretAnswer.user_id == user.id)
                   .order_by(models.FretAnswer.received_at, text("fret_answers.rowid")))
    return "".join(json.dumps({
        "id": r.id, "round": r.round_id, "t": r.t, "string": r.string, "fret": r.fret,
        "seconds": r.seconds, "missed": bool(r.missed), "source": r.source, "tuning": r.tuning,
        "instrument": r.instrument,
    }, separators=(",", ":")) + "\n" for r in rows)


def build_export(db: Session, user: models.User) -> bytes:
    by_song = song_slugs(db, user)
    files: dict[str, str] = {}
    for song in db.exec(select(models.Song).where(
            models.Song.owner_id == user.id, models.Song.deleted_at.is_(None))):
        files[f"songs/{by_song[song.id]}/song.yaml"] = _song_yaml(db, user, song,
                                                                  by_song[song.id])
    setlist_files, setlist_slugs = _setlists(db, user, by_song)
    files.update(setlist_files)
    files["practice/reps.jsonl"] = _ledger(db, user, by_song, setlist_slugs)
    if answers := _fret_answers(db, user):
        files["practice/fretboard.jsonl"] = answers
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name in sorted(files):
            info = zipfile.ZipInfo(name, date_time=_EPOCH)
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, files[name].encode("utf-8"))
    return buf.getvalue()
