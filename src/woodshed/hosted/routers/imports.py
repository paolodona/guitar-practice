"""Migration endpoints (docs/09 section 8, tasks 6.1 and 6.3).

    POST /import/song      json {song} or multipart {meta, file}: upsert on (owner, legacy_slug)
    POST /import/setlist   json {slug, setlist}: upsert on (owner, name)
    POST /import/reps      json {reps, setlist_ids}: INSERT-or-ignore on the original rep id
    GET  /import/summary   what the server would serve, for `migrate-local --verify`
    GET  /export           a zip in the repo layout (cookie session or CLI bearer)

The import and summary routes take a **CLI bearer** session only: a bearer token may call just
the agent WS and the import endpoints (section 4.2), so a browser cookie is refused here and
a CLI token is refused everywhere else. There is no CSRF check because a bearer header is not
ambient. `importing.py` holds the rules; this module is the HTTP shell. `/import/setlist` is
not in the section 4.3 table: setlists have no `legacy_slug`, so they need a route of their
own to be idempotent.

`GET /import/summary` is `GET /songs/{id}/progress` for every imported song at once, built by
the same `reps.progress_payload` the progress route serves, because a CLI token may not call
the cookie routes the verify step would otherwise read.
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, ValidationError
from sqlmodel import func, select
from starlette.datastructures import UploadFile

from woodshed import manifest
from woodshed.errors import WoodshedError

from .. import exporting, importing
from ..auth.deps import Authed, Db, bearer_session, optional_session
from ..db import models
from ..errors import ApiError
from ..jobs import enqueue_analysis
from . import reps as reps_router

router = APIRouter(tags=["import"])

CliSession = Annotated[Authed, Depends(bearer_session("cli"))]
_FORM_OVERHEAD = 1024 * 1024
_cli_only = bearer_session("cli")


class SongBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    song: dict[str, Any]


class SetlistBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    slug: str
    setlist: dict[str, Any]


class RepsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reps: list[dict[str, Any]]
    setlist_ids: dict[str, str] = {}


def _invalid(exc: Exception) -> ApiError:
    if isinstance(exc, ValidationError):
        fields = [{"field": ".".join(str(p) for p in e["loc"]), "message": e["msg"]}
                  for e in exc.errors()]
        return ApiError(400, "invalid", fields=fields)
    return ApiError(400, "invalid", message=str(exc))


def _meta(data: object) -> manifest.Song:
    try:
        body = SongBody.model_validate(data)
        return manifest.Song.model_validate(body.song)
    except (ValidationError, WoodshedError) as exc:  # a bad span raises WoodshedError
        raise _invalid(exc) from exc


@router.post("/import/song")
async def import_song(request: Request, db: Db, auth: CliSession) -> Response:
    settings = request.app.state.settings
    max_bytes = settings.max_upload_mb * 1024 * 1024
    kind = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if kind == "application/json":
        try:
            data = await request.json()
        except ValueError:
            raise ApiError(400, "invalid_json") from None
        meta = _meta(data)
        payload, created = await run_in_threadpool(
            importing.import_song, db, auth.user, meta, upload=None,
            data_dir=Path(settings.data_dir), max_bytes=max_bytes, probe=request.app.state.probe)
        return _json(payload, 201 if created else 200)
    if kind != "multipart/form-data":
        raise ApiError(415, "unsupported_media_type")
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_bytes + _FORM_OVERHEAD:
        raise ApiError(413, "too_large", max_bytes=max_bytes)
    form = await request.form(max_files=1, max_fields=5)
    try:
        raw = form.get("meta")
        upload = form.get("file")
        if not isinstance(raw, str):
            raise ApiError(400, "meta_required")
        try:
            meta = _meta(json.loads(raw))
        except ValueError:
            raise ApiError(400, "invalid_json") from None
        if not isinstance(upload, UploadFile):
            raise ApiError(400, "file_required")
        payload, created = await run_in_threadpool(
            importing.import_song, db, auth.user, meta, upload=upload.file,
            data_dir=Path(settings.data_dir), max_bytes=max_bytes, probe=request.app.state.probe)
    finally:
        await form.close()
    blob = db.get(models.AudioBlob, meta.recording.sha256)
    if blob is not None:
        enqueue_analysis(request.app, blob.sha256, blob.analysis_state)
    return _json(payload, 201 if created else 200)


def _json(payload: dict, status: int) -> Response:
    return JSONResponse(payload, status_code=status, headers={"Cache-Control": "no-store"})


@router.post("/import/setlist")
def import_setlist(body: SetlistBody, db: Db, auth: CliSession) -> Response:
    try:
        meta = manifest.Setlist.model_validate(body.setlist)
    except (ValidationError, WoodshedError) as exc:
        raise _invalid(exc) from exc
    payload, created = importing.import_setlist(db, auth.user, meta)
    return _json({**payload, "slug": body.slug}, 201 if created else 200)


@router.post("/import/reps")
def import_reps(body: RepsBody, db: Db, auth: CliSession) -> dict:
    try:
        reps = [importing.ImportRep.model_validate(r) for r in body.reps]
    except ValidationError as exc:
        raise _invalid(exc) from exc
    return importing.import_reps(db, auth.user, reps, body.setlist_ids)


@router.get("/import/summary")
def summary(db: Db, auth: CliSession) -> dict:
    """Per imported song: rep rows, readiness, and each section's passes / cleans / minutes,
    computed by the progress route's own function over *my* sections and *my* reps."""
    user = auth.user
    songs: dict[str, Any] = {}
    for song in db.exec(select(models.Song).where(
            models.Song.owner_id == user.id, models.Song.legacy_slug.is_not(None))):
        mine = reps_router.load_my_reps(db, user, song.id)
        payload = reps_router.progress_payload(
            reps_router.load_my_song(db, user, song), mine, weeks="4")
        songs[song.legacy_slug] = {
            "id": song.id,
            "tombstone": importing.is_tombstone(song),
            "reps": len(mine),
            "readiness": payload["readiness"]["ratio"],
            "totals": payload["totals"],
            "sections": {s["id"]: {"passes": s["reps"], "cleans": s["cleans"],
                                   "minutes": s["minutes"]} for s in payload["sections"]},
        }
    total = db.exec(select(func.count()).select_from(models.Rep).where(
        models.Rep.user_id == user.id)).one()
    return {"reps": total, "songs": songs}


# export ------------------------------------------------------------------------------------


def _export_user(request: Request, db: Db) -> Authed:
    """A signed-in browser (the Settings download) or a CLI token (the round-trip check)."""
    return optional_session(request, db) or _cli_only(request, db)


@router.get("/export")
def export(db: Db, auth: Annotated[Authed, Depends(_export_user)]) -> Response:
    data = exporting.build_export(db, auth.user)
    stamp = date.today().strftime("%Y%m%d")
    return Response(
        data, media_type="application/zip",
        headers={"Cache-Control": "no-store",
                 "Content-Disposition": f'attachment; filename="practice-export-{stamp}.zip"'})


__all__ = ["router"]
