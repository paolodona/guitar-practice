"""Songs (docs/09 section 4.3; tasks 1.6, 2.4 and 2.7).

* `GET /songs`, `POST /songs` (multipart = upload with audio, json = metadata only, a song
  that "needs audio"), `POST /songs/{id}/audio` (owner: the recording for such a song),
  `GET /songs/{id}`, `PATCH`, `DELETE` (owner, soft).
* `GET /songs/{id}/audio|proxy|peaks` and `/sections/{key}/beats`: media (see `media.py`).

Every authorization check is `access.py`'s, and every denial is its 404. `GET /songs/{id}`
is the old `server.py::_song` payload built *per user*: my sections (a first view creates my
`full_song` one), lanes and ancestors derived from the spans, the ledger-derived starting
speed and readiness, and `shift` resolved member override > entry default > derived.
"""

from __future__ import annotations

import mimetypes
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Body, Depends, Header, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
)
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select
from starlette.datastructures import FormData, UploadFile

from woodshed import ledger, practice, sections, tuning
from woodshed import loudness as loudness_module
from woodshed.errors import WoodshedError
from woodshed.ladder import LadderConfig, starting_speed
from woodshed.manifest import Section as DomainSection
from woodshed.manifest import Song as DomainSong
from woodshed.manifest import default_start_speed, effective_start_speed, whole_song_section
from woodshed.setlist import resolve

from .. import access, confirm, domain, media, setlist_ops
from ..auth.deps import CurrentUser, Db, require_same_origin
from ..db.models import (
    AudioBlob,
    Cue,
    Rep,
    Section,
    Setlist,
    SetlistEntry,
    Song,
    User,
    UserEntryOverride,
    UserSongSettings,
    now_iso,
)
from ..errors import ApiError
from ..jobs import enqueue_analysis
from ..storage.blobs import attach_upload, blob_path, ingest_upload
from .settings_api import settings_payload

router = APIRouter(prefix="/songs", tags=["songs"], dependencies=[Depends(require_same_origin)])

# Room for multipart boundaries and the text fields around the file part.
_FORM_OVERHEAD = 1024 * 1024

# request bodies ---------------------------------------------------------------------------

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]


def _known_tuning(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    if not value:
        return None
    try:
        tuning.pitch_of(value)
    except WoodshedError as exc:
        raise ValueError(f"unknown tuning {value!r}") from exc
    return value


class SongCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Title
    artist: Text | None = None
    album: Text | None = None
    recording_tuning: str | None = None

    _tuning = field_validator("recording_tuning")(_known_tuning)


class TempoPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    bpm: float = Field(ge=0, le=400)
    grid_offset_s: float = 0.0
    time_signature: str = Field(default="4/4", pattern=r"^\d{1,2}/\d{1,2}$")
    source: Literal["detected", "refined", "tapped", "manual"] = "manual"
    confidence: float | None = Field(default=None, ge=0, le=1)


class LoudnessPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    integrated_lufs: float = Field(le=0)  # 0 is the "never measured" sentinel
    peak_dbfs: float = Field(le=0)
    source: Literal["measured", "manual"] = "manual"


class SongPatch(BaseModel):
    """Only the fields present change; `null` clears the optional ones."""

    model_config = ConfigDict(extra="forbid")

    title: Title = None  # type: ignore[assignment]  # absent = unchanged; an explicit null fails
    artist: Text | None = None
    album: Text | None = None
    spotify_id: Text | None = None
    source_note: Text | None = None
    recording_tuning: str | None = None
    tempo: TempoPatch | None = None
    loudness: LoudnessPatch | None = None

    _tuning = field_validator("recording_tuning")(_known_tuning)


def _parse[M: BaseModel](model: type[M], data: object) -> M:
    try:
        return model.model_validate(data)
    except ValidationError as exc:
        fields = [{"field": ".".join(str(p) for p in e["loc"]), "message": e["msg"]}
                  for e in exc.errors()]
        raise ApiError(400, "invalid", fields=fields) from exc


# list and create -------------------------------------------------------------------------


def _row(song: Song, blob: AudioBlob | None, me: User) -> dict:
    return {
        "id": song.id, "title": song.title, "artist": song.artist, "album": song.album,
        "recording_tuning": song.recording_tuning, "owned": song.owner_id == me.id,
        "needs_audio": song.blob_sha256 is None,
        "duration_s": blob.duration_s if blob is not None else None,
        "blob_sha8": song.blob_sha256[:8] if song.blob_sha256 else None,
    }


@router.get("")
def list_songs(db: Db, user: CurrentUser) -> dict:
    """Mine plus everything readable through a setlist I belong to."""
    songs = db.exec(access._readable_songs(user).order_by(Song.created_at, Song.id)).all()
    shas = {s.blob_sha256 for s in songs if s.blob_sha256}
    blobs = {b.sha256: b for b in db.exec(select(AudioBlob).where(AudioBlob.sha256.in_(shas)))} \
        if shas else {}
    return {"songs": [_row(s, blobs.get(s.blob_sha256), user) for s in songs]}


@router.post("", status_code=201)
async def create_song(request: Request, db: Db, user: CurrentUser) -> dict:
    kind = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if kind == "application/json":
        try:
            data = await request.json()
        except ValueError:
            raise ApiError(400, "invalid_json") from None
        return await run_in_threadpool(_create_metadata_only, db, user, data)
    return await _upload_song(request, db, user)


def _create_metadata_only(db: Session, user: User, data: object) -> dict:
    body = _parse(SongCreate, data)
    song = Song(owner_id=user.id, title=body.title, artist=body.artist or None,
                album=body.album or None, recording_tuning=body.recording_tuning)
    db.add(song)
    db.commit()
    db.refresh(song)
    return _row(song, None, user)


@asynccontextmanager
async def _uploaded(request: Request) -> AsyncIterator[tuple[FormData, UploadFile, int]]:
    """The multipart form, its `file` part and the size limit; closes the form afterwards."""
    max_bytes = request.app.state.settings.max_upload_mb * 1024 * 1024
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_bytes + _FORM_OVERHEAD:
        raise ApiError(413, "too_large", max_bytes=max_bytes)  # before reading any of it
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise ApiError(415, "unsupported_media_type")
    # Starlette spools the file part to a temp file past 1 MiB, so memory stays flat.
    form = await request.form(max_files=1, max_fields=20)
    try:
        upload = form.get("file")
        if not isinstance(upload, UploadFile):
            raise ApiError(400, "file_required")
        yield form, upload, max_bytes
    finally:
        await form.close()


async def _upload_song(request: Request, db: Db, user: User) -> dict:
    async with _uploaded(request) as (form, upload, max_bytes):

        def text(name: str) -> str | None:
            value = form.get(name)
            return value if isinstance(value, str) else None

        # A `sha256` field, if sent, is never read: the server hashes the bytes itself.
        song, blob = await run_in_threadpool(
            ingest_upload, db, user, upload.file,
            data_dir=Path(request.app.state.settings.data_dir), max_bytes=max_bytes,
            probe=request.app.state.probe, filename=upload.filename,
            title=text("title"), artist=text("artist"),
            recording_tuning=text("recording_tuning"),
        )
    enqueue_analysis(request.app, blob.sha256, blob.analysis_state)
    return {
        "id": song.id, "title": song.title, "artist": song.artist, "album": song.album,
        "recording_tuning": song.recording_tuning, "needs_audio": False,
        "blob_sha8": blob.sha256[:8], "bytes": blob.bytes, "duration_s": blob.duration_s,
    }


@router.post("/{song_id}/audio")
async def attach_audio(song_id: str, request: Request, db: Db, user: CurrentUser) -> dict:
    """The recording for a song that has none. Checked before the body is read."""
    song = await run_in_threadpool(access.get_owned_song, db, user, song_id)
    if song.blob_sha256 is not None:
        raise ApiError(409, "has_audio")
    async with _uploaded(request) as (_, upload, max_bytes):
        song, blob = await run_in_threadpool(
            attach_upload, db, user, song_id, upload.file,
            data_dir=Path(request.app.state.settings.data_dir), max_bytes=max_bytes,
            probe=request.app.state.probe)
    enqueue_analysis(request.app, blob.sha256, blob.analysis_state)
    return _row(song, blob, user)


# the per-user payload ----------------------------------------------------------------------


def _resume(reps: list, song: DomainSong, section: DomainSection,
            auto_advance: bool = True) -> tuple[float, int]:
    """`(starting_speed_pct, clean_at_speed)`: where this section resumes, from my ledger.

    The same arithmetic as `server.py`'s `_section_starting_speed` / `_section_clean_at_speed`
    (a test pins the two together). A `full_song` section has no rung: it resumes at the speed
    of the last pass, else its Start (`manifest.effective_start_speed`), and reports 0 clean.

    After a "go back to" mark the ladder ignores my earlier clean reps at its speed and above
    (`ledger.clean_by_speed`), and I resume at least at that speed.

    With auto speed-up off (my `defaults.auto_advance`), nothing moves the speed but me, so a
    section resumes where I last played it, its clean reps there banked up to the count that
    makes it "ready" (never one rung higher, which would be the ladder advancing by itself).
    """
    practice_cfg = song.practice
    # "Go back to" (2026-12-22): the newest mark sets where I land -- not one rung above the
    # highest speed still earned below it, which could be well under the speed I chose.
    rewind = None if section.full_song else ledger.latest_rewind(reps, song.slug, section.id)
    if not auto_advance and not section.full_song:
        last = ledger.last_speed(reps, song.slug, section.id)
        if rewind is not None:
            last_t = ledger.last_practised(reps, song.slug, section.id)
            if last_t is None or last_t <= datetime.fromisoformat(rewind.t.replace("Z", "+00:00")):
                last = rewind.rewind_to  # nothing played since I went back
        if last is not None:
            last = min(last, section.target_speed)
            reps_to_advance = (section.reps_to_advance if section.reps_to_advance is not None
                               else practice_cfg.reps_to_advance)
            banked = ledger.clean_by_speed(reps, song.slug, section.id).get(last, 0)
            return last, min(banked, reps_to_advance)
    if section.full_song:
        last = ledger.last_speed(reps, song.slug, section.id)
        if last is not None:
            return last, 0
        return effective_start_speed(section), 0
    cfg = LadderConfig(
        start_speed=effective_start_speed(section),
        ladder_step=(section.ladder_step if section.ladder_step is not None
                     else practice_cfg.ladder_step),
        reps_to_advance=(section.reps_to_advance if section.reps_to_advance is not None
                         else practice_cfg.reps_to_advance),
        target_speed=section.target_speed,
    )
    counts = ledger.clean_by_speed(reps, song.slug, section.id)
    rung = starting_speed(counts, cfg)
    if rewind is not None:
        rung = min(max(rung, rewind.rewind_to), section.target_speed)
    return rung, min(counts.get(rung, 0), max(0, cfg.reps_to_advance - 1))


def _my_sections(db: Session, user: User, song: Song, blob: AudioBlob | None) -> list[Section]:
    """My rows for the song; the first view of a song with audio creates my `full_song`
    section (docs/09 section 3.3), so every song has something to practise."""
    stmt = select(Section).where(Section.user_id == user.id, Section.song_id == song.id)
    rows = list(db.exec(stmt))
    if not rows and blob is not None and blob.duration_s:
        whole = whole_song_section(blob.duration_s)
        db.add(Section(user_id=user.id, song_id=song.id, key=whole.id, name=whole.name,
                       start_s=whole.start_s, end_s=whole.end_s, snapped=whole.snapped,
                       target_speed=whole.target_speed, full_song=1))
        try:
            db.commit()
        except IntegrityError:  # a concurrent first view won the race; use its row
            db.rollback()
        rows = list(db.exec(stmt))
    return rows


def _setlist_context(db: Session, user: User, song: Song, setlist_id: str | None):
    """`(setlist, entry)` when `?setlist=` names a setlist I belong to with a live entry for
    this song; otherwise None. A stale or foreign id degrades to "no setlist" rather than
    404ing the whole song page (the old `_song`'s rule, and it says nothing about who exists)."""
    if not setlist_id:
        return None
    try:
        setlist = access.get_member_setlist(db, user, setlist_id)
    except ApiError:
        return None
    entry = db.exec(select(SetlistEntry).where(
        SetlistEntry.setlist_id == setlist.id, SetlistEntry.song_id == song.id,
        SetlistEntry.removed_at.is_(None))).first()
    return (setlist, entry) if entry is not None else None


def _playback(
    db: Session, user: User, song: Song, context
) -> tuple[dict, float, float, dict | None]:
    """`(shift{value,source}, tempo_pct, gain_db, setlist)`: override > entry > derived."""
    if context is None:
        return {"value": 0, "source": "derived"}, 100.0, 0.0, None
    setlist, entry = context
    mine = db.get(UserEntryOverride, (user.id, setlist.id, song.id))
    try:
        derived = domain.derived_shift(setlist.tuning, song.recording_tuning)
    except WoodshedError:  # a setlist tuning this build does not know derives nothing
        derived = 0
    value, source = resolve(mine.shift if mine else None, entry.default_shift, derived)
    tempo_pct, _ = resolve(mine.tempo_pct if mine else None, entry.default_tempo_pct, 100.0)
    gain_db, _ = resolve(mine.gain_db if mine else None, entry.default_gain_db, 0.0)
    return ({"value": tuning.clamp_shift(value), "source": source}, tempo_pct, gain_db,
            {"id": setlist.id, "name": setlist.name})


def _song_url(song_id: str, route: str, sha: str) -> str:
    return f"/api/v1/songs/{song_id}/{route}?v={sha[:8]}"


def song_payload(db: Session, user: User, song: Song, setlist_id: str | None = None) -> dict:
    blob = db.get(AudioBlob, song.blob_sha256) if song.blob_sha256 else None
    rows = _my_sections(db, user, song, blob)
    settings = db.get(UserSongSettings, (user.id, song.id))
    cues = list(db.exec(select(Cue).where(Cue.user_id == user.id, Cue.song_id == song.id)))
    domain_song = domain.song_from_rows(song, sections=rows, settings=settings, cues=cues,
                                        blob=blob)
    # Order and lanes are both (start_s, -duration); nothing about nesting is stored.
    spans = sorted(domain_song.sections, key=lambda s: (s.start_s, -s.duration))
    lanes = sections.assign_lanes(spans)
    reps = [domain.rep_from_row(r) for r in db.exec(
        select(Rep).where(Rep.user_id == user.id, Rep.song_id == song.id).order_by(Rep.t))]
    shift, tempo_pct, gain_db, setlist = _playback(
        db, user, song, _setlist_context(db, user, song, setlist_id))
    # A setlist tempo_pct scales the target readiness is measured against (one function).
    scaled = domain_song.model_copy(update={"sections": [
        s.model_copy(update={"target_speed": domain.scaled_target_speed(s.target_speed, tempo_pct)})
        for s in domain_song.sections]})
    readiness = practice.song_readiness(scaled, reps, domain_song.practice)

    # Each section's own progress, the song list's measure per section (2026-12-22): reached
    # against the same scaled target the readiness above uses, when it was last played, and
    # whether it is going rusty. Derived from my ledger per request, never stored.
    now = datetime.now(UTC)
    scaled_by_id = {s.id: s for s in scaled.sections}
    auto_advance = settings_payload(user)["defaults"]["auto_advance"]
    section_payloads = []
    for section in spans:
        speed, banked = _resume(reps, domain_song, section, auto_advance)
        measured = scaled_by_id[section.id]
        last = ledger.last_practised(reps, domain_song.slug, section.id)
        section_payloads.append({
            **section.model_dump(mode="json"),
            "lane": lanes[section.id],
            "ancestors": [a.id for a in sections.ancestors(spans, section.id)],
            "starting_speed_pct": speed,
            "clean_at_speed": banked,
            "default_start_speed": default_start_speed(section),
            "reached": practice.reached(reps, scaled, measured, domain_song.practice),
            "last_practised": last.isoformat() if last else None,
            "is_cold": practice.is_cold(reps, scaled, measured, now=now),
        })

    sha = song.blob_sha256

    def url(route: str) -> str | None:
        return _song_url(song.id, route, sha) if sha else None

    loudness = domain_song.loudness
    return {
        "id": song.id,
        "slug": song.id,  # the old screens still read `slug`
        "owned": song.owner_id == user.id,
        "needs_audio": sha is None,
        # My "Auto speed-up" switch (/me/settings), so the practice screen has it at mount.
        "auto_advance": auto_advance,
        "title": song.title,
        "artist": song.artist,
        "album": song.album,
        "recording": domain_song.recording.model_dump(mode="json"),
        "tempo": domain_song.tempo.model_dump(mode="json"),
        "loudness": loudness.model_dump(mode="json"),
        # Derived at serve time, never stored and never baked into a blob or render.
        # Plus the setlist entry's resolved gain_db, clamped (domain.combined_gain_db).
        "loudness_gain_db": domain.combined_gain_db(
            loudness_module.gain_db(loudness.integrated_lufs, loudness.peak_dbfs), gain_db),
        "practice": domain_song.practice.model_dump(mode="json"),
        "shift": shift,
        "tempo_pct": tempo_pct,
        "gain_db": gain_db,
        "setlist": setlist,
        "audio_url": url("audio"),
        "proxy_url": url("proxy"),
        "peaks_url": url("peaks"),
        "demucs_available": False,  # guitar isolation is not offered in the hosted app
        "patch_changes": [c.model_dump(mode="json") for c in domain_song.patch_changes],
        "readiness": {
            "ratio": readiness.ratio,
            "intervals": [
                {"start_s": i.start_s, "end_s": i.end_s, "span_id": i.span_id,
                 "reached": i.reached}
                for i in readiness.intervals
            ],
        },
        "sections": section_payloads,
    }


@router.get("/{song_id}")
def get_song(song_id: str, db: Db, user: CurrentUser, setlist: str | None = None) -> dict:
    song = access.get_readable_song(db, user, song_id)
    return song_payload(db, user, song, setlist)


# patch and delete (owner) ------------------------------------------------------------------


@router.patch("/{song_id}")
def patch_song(song_id: str, db: Db, user: CurrentUser,
               data: Annotated[dict, Body()]) -> dict:
    song = access.get_owned_song(db, user, song_id)
    body = _parse(SongPatch, data)
    for name in body.model_fields_set - {"tempo", "loudness"}:
        setattr(song, name, getattr(body, name))
    if body.tempo is not None:
        t = body.tempo
        song.tempo_bpm, song.tempo_source = t.bpm, t.source
        song.grid_offset_s, song.time_signature = t.grid_offset_s, t.time_signature
        song.tempo_confidence = t.confidence
    if body.loudness is not None:
        song.loudness_lufs = body.loudness.integrated_lufs
        song.loudness_peak_dbfs = body.loudness.peak_dbfs
        song.loudness_source = body.loudness.source
    song.updated_at = now_iso()
    db.add(song)
    db.commit()
    db.refresh(song)
    return song_payload(db, user, song)


@router.delete("/{song_id}")
def delete_song(song_id: str, db: Db, user: CurrentUser,
                body: Annotated[confirm.ConfirmBody | None, Body()] = None) -> Response:
    """Soft delete, on the confirm protocol: the owner only. Members (other than the owner) of
    every live setlist holding the song lose it, so the count must be confirmed; the delete and
    one `entry_removed` change per affected setlist then land in ONE transaction, which is what
    gives those members the 'changed' notice and the live push."""
    song = access.get_owned_song(db, user, song_id)
    audience = confirm.song_delete_audience(db, song, user.id)
    n = len(audience)
    given = body.confirm_affected if body else None
    if n > 0 and given != n:
        noun = "person" if n == 1 else "people"
        raise ApiError(409, "confirm", affected=n,
                       names=[confirm.label(u) for u in audience[:confirm.NAMES_SHOWN]],
                       message=f"Deleting '{song.title}' removes it for {n} {noun}")
    setlists = db.exec(select(Setlist).where(
        SetlistEntry.song_id == song.id, SetlistEntry.removed_at.is_(None),
        Setlist.id == SetlistEntry.setlist_id, Setlist.deleted_at.is_(None),
    ).distinct().order_by(Setlist.id)).all()
    song.deleted_at = now_iso()
    db.add(song)
    events = []
    for sl in setlists:
        others = len(confirm.other_members(db, sl.id, user.id))
        if others:  # an owner-only setlist has nobody to tell
            events.append(setlist_ops.apply_change(
                db, sl, user, "entry_removed",
                {"song_id": song.id, "title": song.title, "reason": "song_deleted"},
                others, commit=False))
    db.commit()  # reps, sections and the blob are untouched; the blob is collected later
    for event in events:
        setlist_ops.publish(event)
    return Response(status_code=204)


# media -------------------------------------------------------------------------------------


def _blob(db: Session, user: User, song_id: str) -> tuple[Song, AudioBlob]:
    song = access.get_readable_song(db, user, song_id)
    blob = db.get(AudioBlob, song.blob_sha256) if song.blob_sha256 else None
    if blob is None:
        raise access.not_found()  # a song that still needs audio has nothing to serve
    return song, blob


def _source(request: Request, blob: AudioBlob) -> Path:
    path = blob_path(Path(request.app.state.settings.data_dir), blob.sha256)
    if not path.is_file():
        raise access.not_found()
    return path


@router.get("/{song_id}/audio")
def get_audio(song_id: str, request: Request, db: Db, user: CurrentUser, v: str | None = None,
              range_: Annotated[str | None, Header(alias="Range")] = None) -> Response:
    _, blob = _blob(db, user, song_id)
    content_type = mimetypes.guess_type(f"x.{blob.ext}")[0] or "application/octet-stream"
    return media.serve_file(_source(request, blob), content_type, range_,
                            media.cache_control(v, blob.sha256))


@router.get("/{song_id}/proxy")
def get_proxy(song_id: str, request: Request, db: Db, user: CurrentUser, v: str | None = None,
              range_: Annotated[str | None, Header(alias="Range")] = None) -> Response:
    _, blob = _blob(db, user, song_id)
    data_dir = Path(request.app.state.settings.data_dir)
    path = media.ensure_proxy(db, data_dir, blob.sha256, _source(request, blob))
    return media.serve_file(path, "audio/ogg", range_, media.cache_control(v, blob.sha256))


@router.get("/{song_id}/peaks")
def get_peaks(song_id: str, request: Request, db: Db, user: CurrentUser, v: str | None = None,
              level: str | None = None) -> Response:
    _, blob = _blob(db, user, song_id)
    try:
        wanted = int(level) if level else 1024  # peaks.DEFAULT_LEVEL: the whole-song overview
    except ValueError:
        raise ApiError(400, "invalid", fields=[{"field": "level", "message": "not an integer"}]
                       ) from None
    data_dir = Path(request.app.state.settings.data_dir)
    levels = media.ensure_peaks(db, data_dir, blob.sha256, _source(request, blob))
    if str(wanted) not in levels:
        raise access.not_found()
    return JSONResponse({"level": wanted, "peaks": levels[str(wanted)]},
                        headers={"Cache-Control": media.cache_control(v, blob.sha256)})


@router.get("/{song_id}/sections/{key}/beats")
def get_beats(song_id: str, key: str, request: Request, db: Db, user: CurrentUser) -> dict:
    """Where *my* section's beats are, in SOURCE seconds (a section is private to its user,
    so someone else's key is a 404). An empty `beats` list is a legitimate 200."""
    song, blob = _blob(db, user, song_id)
    row = db.exec(select(Section).where(Section.user_id == user.id, Section.song_id == song.id,
                                        Section.key == key)).first()
    if row is None:
        raise access.not_found()
    settings = db.get(UserSongSettings, (user.id, song.id))
    domain_song = domain.song_from_rows(song, sections=[row], settings=settings, blob=blob)
    data_dir = Path(request.app.state.settings.data_dir)
    return media.ensure_beats(db, data_dir, blob.sha256, _source(request, blob), domain_song,
                              domain_song.sections[0])
