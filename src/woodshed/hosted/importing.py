"""The database side of the migration (docs/09 section 8, task 6.1).

`woodshed migrate-local` reads the file repo and sends it here, one song, one setlist and one
batch of ledger lines at a time. Three rules shape every function:

* **Idempotent.** A song is keyed `(owner, legacy_slug)`, a setlist `(owner, name)`, a rep by
  its original id. Running the whole thing twice changes no count.
* **The server's copy wins on a re-run.** A second import only *fills in* what is missing (a
  section key, a cue, the audio); it never overwrites a title, a tempo or a section somebody
  edited on the server since. The one exception is a *tombstone* (below), which the song's own
  import completes.
* **No ledger line is dropped.** A rep whose slug matches no song gets a **tombstone** song:
  owned by the user, `deleted_at` set, no blob, `legacy_slug` set, `source_note` starting with
  `TOMBSTONE_PREFIX`. The reps keep a real `song_id`; the song is simply hidden everywhere a
  soft-deleted song is. When the song's own import arrives later it revives the tombstone
  (a song the user deleted on the server is *not* a tombstone and is left alone).

`reps` is append-only, so this module only ever INSERTs into it. Archive lines do not go
through the live-posting limits (`POST /reps` refuses speed 0 and unknown sources): a line
that was true on disk is kept as it was.
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import BinaryIO

from pydantic import AliasChoices, BaseModel, ConfigDict, Field
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

from woodshed import manifest

from .db import models
from .errors import ApiError
from .storage.blobs import (
    NotAudio,
    Probe,
    ProbeUnavailable,
    blob_path,
    stage_upload,
    used_bytes,
)

TOMBSTONE_PREFIX = "tombstone"
TOMBSTONE_NOTE = f"{TOMBSTONE_PREFIX}: the ledger names this slug; the repo had no such song"
MAX_REPS_PER_BATCH = 1000
GX100_DRIVER = "gx100"


def is_tombstone(song: models.Song) -> bool:
    return (song.deleted_at is not None and song.blob_sha256 is None
            and (song.source_note or "").startswith(TOMBSTONE_PREFIX))


# bodies -----------------------------------------------------------------------------------


class ImportRep(BaseModel):
    """One `reps.jsonl` line as written on disk (`pass`, `loop_s`, ...)."""

    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    id: str = Field(min_length=1, max_length=64)
    t: str
    song: str = Field(min_length=1)
    section: str = Field(min_length=1)
    speed: float
    semitones: int = 0
    passed: bool = Field(True, validation_alias=AliasChoices("pass", "passed"))
    clean: bool = False
    loop_s: float = 0.0
    setlist: str | None = None
    source: str = "ui"
    retracted: bool = False
    retracts: str | None = None
    rewind_to: float | None = None


def _aware(t: str) -> bool:
    try:
        return datetime.fromisoformat(t.replace("Z", "+00:00")).tzinfo is not None
    except ValueError:
        return False


# songs ------------------------------------------------------------------------------------


def find_song(db: Session, user: models.User, slug: str) -> models.Song | None:
    return db.exec(select(models.Song).where(
        models.Song.owner_id == user.id, models.Song.legacy_slug == slug)).first()


def _declare(song: models.Song, meta: manifest.Song) -> None:
    song.title = meta.title.strip()[:200] or meta.slug
    song.artist = meta.artist or None
    song.album = meta.album or None
    song.recording_tuning = meta.recording.tuning
    song.spotify_id = meta.recording.spotify_id
    song.source_note = meta.recording.source
    song.tempo_bpm = meta.tempo.bpm
    song.tempo_source = meta.tempo.source
    song.grid_offset_s = meta.tempo.grid_offset_s
    song.time_signature = meta.tempo.time_signature
    song.tempo_confidence = meta.tempo.confidence
    song.loudness_lufs = meta.loudness.integrated_lufs
    song.loudness_peak_dbfs = meta.loudness.peak_dbfs
    song.loudness_source = meta.loudness.source
    song.updated_at = models.now_iso()


def _add_sections(db: Session, user: models.User, song: models.Song,
                  meta: manifest.Song) -> int:
    """Section keys are the ORIGINAL ids (what the ledger names) and positions are the YAML's
    source seconds, untouched. Only keys and exact spans I do not already have are added."""
    mine = list(db.exec(select(models.Section).where(
        models.Section.user_id == user.id, models.Section.song_id == song.id)))
    keys = {s.key for s in mine}
    spans = {(s.start_s, s.end_s) for s in mine}
    added = 0
    for s in meta.sections:
        if s.id in keys or (s.start_s, s.end_s) in spans:
            continue
        db.add(models.Section(
            user_id=user.id, song_id=song.id, key=s.id, name=s.name, start_s=s.start_s,
            end_s=s.end_s, snapped=s.snapped, target_speed=s.target_speed,
            start_speed=s.start_speed, ladder_step=s.ladder_step,
            reps_to_advance=s.reps_to_advance, notes=s.notes,
            counts_toward_readiness=int(s.counts_toward_readiness),
            lead_in_beats=s.lead_in_beats, full_song=int(s.full_song)))
        keys.add(s.id)
        spans.add((s.start_s, s.end_s))
        added += 1
    return added


def _add_cues(db: Session, user: models.User, song: models.Song, meta: manifest.Song) -> int:
    have = {c.at_s for c in db.exec(select(models.Cue).where(
        models.Cue.user_id == user.id, models.Cue.song_id == song.id,
        models.Cue.driver == GX100_DRIVER))}
    added = 0
    for pc in meta.patch_changes:
        if pc.at_s in have:
            continue
        payload = {k: v for k, v in pc.model_dump(mode="json").items() if k != "at_s"}
        db.add(models.Cue(user_id=user.id, song_id=song.id, at_s=pc.at_s, driver=GX100_DRIVER,
                          payload_json=json.dumps(payload, sort_keys=True)))
        have.add(pc.at_s)
        added += 1
    return added


def _add_settings(db: Session, user: models.User, song: models.Song,
                  meta: manifest.Song) -> None:
    if db.get(models.UserSongSettings, (user.id, song.id)) is None:
        db.add(models.UserSongSettings(
            user_id=user.id, song_id=song.id,
            practice_json=json.dumps(meta.practice.model_dump(mode="json"), sort_keys=True)))


def bind_blob(
    db: Session, user: models.User, staged: tuple[Path, str, int], *, data_dir: Path,
    probe: Probe, holds_it: bool,
) -> models.AudioBlob:
    """Store already-staged bytes as a blob (the half of `storage.blobs.ingest_upload` that
    does not create a song). The caller owns `staged` and deletes the temp file afterwards."""
    tmp, sha, size = staged
    blob = db.get(models.AudioBlob, sha)
    used = used_bytes(db, user.id)
    if not holds_it and used + size > user.upload_quota_bytes:
        raise ApiError(413, "quota", used=used, quota=user.upload_quota_bytes)
    info = None
    if blob is None:
        try:
            info = probe(tmp)
        except NotAudio as exc:
            raise ApiError(415, "not_audio") from exc
        except ProbeUnavailable as exc:
            raise ApiError(503, "audio_check_unavailable") from exc
    final = blob_path(data_dir, sha)
    if not final.exists():
        final.parent.mkdir(parents=True, exist_ok=True)
        tmp.replace(final)  # same filesystem as <data>/tmp: atomic, and the bytes are untouched
    if blob is None:
        assert info is not None
        blob = models.AudioBlob(
            sha256=sha, bytes=size, ext=info.ext, duration_s=info.duration_s,
            sample_rate=info.sample_rate, channels=info.channels, analysis_state="pending")
        db.add(blob)
        db.flush()
    return blob


def import_song(
    db: Session, user: models.User, meta: manifest.Song, *, upload: BinaryIO | None,
    data_dir: Path, max_bytes: int, probe: Probe,
) -> tuple[dict, bool]:
    """Upsert one song on `(owner, legacy_slug)`. Returns `(payload, created)`."""
    staged = None
    try:
        sha = None
        if upload is not None:
            staged = stage_upload(upload, data_dir / "tmp", max_bytes)
            sha = staged[1]
            if sha != meta.recording.sha256:
                # The yaml's sections were measured against other bytes: stop, name the song.
                raise ApiError(409, "sha_mismatch", slug=meta.slug,
                               expected=meta.recording.sha256, got=sha)
        song = find_song(db, user, meta.slug)
        created = song is None
        if created:
            song = models.Song(owner_id=user.id, legacy_slug=meta.slug, title=meta.title)
            _declare(song, meta)
            db.add(song)
            db.flush()
        elif is_tombstone(song):
            _declare(song, meta)
            song.deleted_at = None  # the song's own import completes the tombstone
            db.add(song)
        if sha is not None:
            if song.blob_sha256 is not None and song.blob_sha256 != sha:
                raise ApiError(409, "audio_differs", slug=meta.slug, bound=song.blob_sha256,
                               got=sha)
            if song.blob_sha256 is None:
                assert staged is not None
                try:
                    blob = bind_blob(db, user, staged, data_dir=data_dir, probe=probe,
                                     holds_it=_holds(db, user, sha))
                except IntegrityError:  # pragma: no cover - a concurrent import of the same bytes
                    db.rollback()
                    raise
                song.blob_sha256 = blob.sha256
                song.updated_at = models.now_iso()
                db.add(song)
        sections = _add_sections(db, user, song, meta)
        cues = _add_cues(db, user, song, meta)
        _add_settings(db, user, song, meta)
        db.commit()
        db.refresh(song)
        return {
            "id": song.id, "legacy_slug": meta.slug, "created": created,
            "needs_audio": song.blob_sha256 is None,
            "audio_matches": (song.blob_sha256 == meta.recording.sha256
                              if song.blob_sha256 else None),
            "blob_sha8": song.blob_sha256[:8] if song.blob_sha256 else None,
            "sections_added": sections, "cues_added": cues,
        }, created
    finally:
        if staged is not None:
            staged[0].unlink(missing_ok=True)


def _holds(db: Session, user: models.User, sha: str) -> bool:
    return db.exec(select(models.Song.id).where(
        models.Song.owner_id == user.id, models.Song.blob_sha256 == sha,
        models.Song.deleted_at.is_(None))).first() is not None


# setlists ---------------------------------------------------------------------------------


def import_setlist(db: Session, user: models.User, meta: manifest.Setlist) -> tuple[dict, bool]:
    """Upsert on `(owner, name)`. Entries keep the file's order and each `shift` becomes the
    entry's `default_shift` (for the owner the effective value as well: override > entry >
    derived, and the owner has no override). A song slug with no live song is `skipped`."""
    existing = db.exec(select(models.Setlist).where(
        models.Setlist.owner_id == user.id, models.Setlist.name == meta.name,
        models.Setlist.deleted_at.is_(None))).first()
    created = existing is None
    if existing is None:
        setlist = models.Setlist(
            owner_id=user.id, name=meta.name, tuning=meta.tuning,
            date=meta.date.isoformat() if meta.date else None,
            venue=meta.venue or None, notes=meta.notes or None,
            runs_target=meta.runs_target)
        db.add(setlist)
        db.flush()
        db.add(models.SetlistMember(setlist_id=setlist.id, user_id=user.id, role="owner"))
    else:
        setlist = existing
    live = list(db.exec(select(models.SetlistEntry).where(
        models.SetlistEntry.setlist_id == setlist.id,
        models.SetlistEntry.removed_at.is_(None))))
    have = {e.song_id for e in live}
    position = len(live)
    added, skipped = 0, []
    for entry in meta.songs:
        song = find_song(db, user, entry.slug)
        if song is None or song.deleted_at is not None:
            skipped.append(entry.slug)
            continue
        if song.id in have:
            continue
        db.add(models.SetlistEntry(setlist_id=setlist.id, song_id=song.id, position=position,
                                   default_shift=entry.shift, added_by=user.id))
        have.add(song.id)
        position += 1
        added += 1
    db.commit()
    return {"id": setlist.id, "created": created, "entries_added": added,
            "skipped": skipped}, created


# reps -------------------------------------------------------------------------------------


def import_reps(
    db: Session, user: models.User, reps: list[ImportRep], setlist_ids: dict[str, str],
) -> dict:
    if len(reps) > MAX_REPS_PER_BATCH:
        raise ApiError(400, "too_many", max=MAX_REPS_PER_BATCH)
    naive = [r.id for r in reps if not _aware(r.t)]
    if naive:
        raise ApiError(400, "invalid_t", ids=naive[:20],
                       message="t must be an ISO-8601 timestamp with a timezone")

    mine = {s.id for s in db.exec(select(models.Setlist).where(
        models.Setlist.owner_id == user.id, models.Setlist.deleted_at.is_(None)))}
    setlist_for = {slug: sid for slug, sid in setlist_ids.items() if sid in mine}

    slugs = {r.song for r in reps}
    songs = {s.legacy_slug: s for s in db.exec(select(models.Song).where(
        models.Song.owner_id == user.id, models.Song.legacy_slug.in_(slugs)))} if slugs else {}
    tombstones = []
    for slug in sorted(slugs - set(songs)):
        tomb = models.Song(owner_id=user.id, legacy_slug=slug, title=slug[:200],
                           source_note=TOMBSTONE_NOTE, deleted_at=models.now_iso())
        db.add(tomb)
        songs[slug] = tomb
        tombstones.append(slug)
    db.flush()

    ids = [r.id for r in reps]
    taken = {row[0]: row[1] for row in db.exec(
        select(models.Rep.id, models.Rep.user_id).where(models.Rep.id.in_(ids)))} if ids else {}
    inserted, duplicates, conflicts, seen = 0, 0, [], set()
    for r in reps:
        if r.id in seen or taken.get(r.id) == user.id:
            duplicates += 1
            continue
        if r.id in taken:
            conflicts.append(r.id)
            continue
        seen.add(r.id)
        db.add(models.Rep(
            id=r.id, user_id=user.id, song_id=songs[r.song].id, section_key=r.section, t=r.t,
            speed=r.speed, semitones=r.semitones, pass_=int(r.passed), clean=int(r.clean),
            loop_s=r.loop_s, setlist_id=setlist_for.get(r.setlist) if r.setlist else None,
            source=r.source, retracted=int(r.retracted),
            retracts=r.retracts if r.retracted else None, rewind_to=r.rewind_to))
        inserted += 1
    db.commit()
    return {"received": len(reps), "inserted": inserted, "duplicates": duplicates,
            "conflicts": conflicts, "tombstones": tombstones}
