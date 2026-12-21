"""Invites and join (docs/09 section 4.3, task 3.2).

A setlist is shared by **invite link only** -- there is no share-by-email. The owner
mints a link; anyone who opens it signs in with Google (open sign-up) and joins.

* The token is `secrets.token_urlsafe(32)`, shown once (in the create response); only its
  sha256 is stored, so the list endpoint cannot repeat it.
* Dead tokens -- unknown, revoked, expired, max-uses reached, setlist deleted -- are one
  and the same 404, and every such failed lookup goes through `PairLimiter` (5 per client
  per 10 minutes, 20 overall, then 429), so a token cannot be guessed.
* Preview is a GET and never joins. Accept is a POST, idempotent: a member (the owner
  included) who accepts again gets the same answer and nothing is written.
* Accepting is one transaction through `setlist_ops.apply_change`: the member row,
  `uses += 1`, the setlist's `version += 1` and one `member_joined` row in
  `setlist_changes` -- the same commit point (and post-commit seam) as every other mutation.
* Revoking stops new joins; it never removes existing members.

`page_router` serves `/join/<token>` (the static `web/join.html`); it is mounted at the
site root, not under `/api/v1`, because `return_to` must be a plain path.
"""

from __future__ import annotations

import secrets
import threading
import time
from datetime import timedelta
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, update
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, col, select

from .. import access, setlist_ops
from ..auth.deps import CurrentUser, Db, optional_session, require_same_origin
from ..auth.google import hash_token, iso, utcnow
from ..auth.limiter import PairLimiter
from ..db import models

# Owner endpoints live under /setlists (they name a setlist); join endpoints under /invites.
router = APIRouter(tags=["invites"], dependencies=[Depends(require_same_origin)])
page_router = APIRouter(include_in_schema=False)

DEFAULT_EXPIRES_DAYS = 14
MAX_EXPIRES_DAYS = 365
_LIMITER_LOCK = threading.Lock()


class InviteBody(BaseModel):
    expires_days: int = Field(default=DEFAULT_EXPIRES_DAYS, ge=1, le=MAX_EXPIRES_DAYS)
    max_uses: int | None = Field(default=None, ge=1, le=10_000)


# owner: mint, list, revoke --------------------------------------------------------------


def _public_base(request: Request) -> str:
    settings = request.app.state.settings
    return (settings.public_url or str(request.base_url)).rstrip("/")


def _status(row: models.SetlistInvite, now_text: str) -> str:
    if row.revoked_at is not None:
        return "revoked"
    if row.expires_at is not None and row.expires_at <= now_text:
        return "expired"
    if row.max_uses is not None and row.uses >= row.max_uses:
        return "used_up"
    return "live"


@router.post("/setlists/{setlist_id}/invites", status_code=201)
def create_invite(setlist_id: str, body: InviteBody, request: Request, db: Db, me: CurrentUser):
    setlist = access.get_owned_setlist(db, me, setlist_id)
    now = utcnow()
    token = secrets.token_urlsafe(32)
    row = models.SetlistInvite(
        setlist_id=setlist.id,
        token_hash=hash_token(token),
        created_by=me.id,
        created_at=iso(now),
        expires_at=iso(now + timedelta(days=body.expires_days)),
        max_uses=body.max_uses,
    )
    db.add(row)
    db.commit()
    # The only time the token is ever returned.
    return {
        "id": row.id,
        "url": f"{_public_base(request)}/join/{token}",
        "expires_at": row.expires_at,
        "max_uses": row.max_uses,
    }


@router.get("/setlists/{setlist_id}/invites")
def list_invites(setlist_id: str, db: Db, me: CurrentUser):
    setlist = access.get_owned_setlist(db, me, setlist_id)
    now_text = iso(utcnow())
    rows = db.exec(
        select(models.SetlistInvite)
        .where(models.SetlistInvite.setlist_id == setlist.id)
        .order_by(col(models.SetlistInvite.created_at).desc(), col(models.SetlistInvite.id))
    ).all()
    return [
        {
            "id": r.id,
            "created_at": r.created_at,
            "expires_at": r.expires_at,
            "max_uses": r.max_uses,
            "uses": r.uses,
            "revoked_at": r.revoked_at,
            "status": _status(r, now_text),
        }
        for r in rows
    ]


@router.delete("/setlists/{setlist_id}/invites/{invite_id}", status_code=204)
def revoke_invite(setlist_id: str, invite_id: str, db: Db, me: CurrentUser) -> Response:
    setlist = access.get_owned_setlist(db, me, setlist_id)
    row = db.get(models.SetlistInvite, invite_id)
    if row is None or row.setlist_id != setlist.id:
        raise access.not_found()
    if row.revoked_at is None:  # revoking twice is harmless; members are never touched
        row.revoked_at = iso(utcnow())
        db.add(row)
        db.commit()
    return Response(status_code=204)


# anyone signed in: preview and accept ---------------------------------------------------


class _Blocked(Exception):
    pass


def _limiter(request: Request) -> PairLimiter:
    state = request.app.state
    with _LIMITER_LOCK:
        if getattr(state, "invite_limiter", None) is None:
            state.invite_limiter = PairLimiter()
    return state.invite_limiter


def _client(request: Request) -> str:
    return request.headers.get("cf-connecting-ip") or (
        request.client.host if request.client else "?"
    )


def _too_many() -> JSONResponse:
    return JSONResponse(
        {"error": "too_many_tries"},
        status_code=429,
        headers={"Retry-After": "600", "Cache-Control": "no-store"},
    )


def _resolve(
    db: Session, request: Request, me: models.User, token: str
) -> tuple[models.SetlistInvite, models.Setlist, bool]:
    """The live invite, its setlist and whether `me` is already a member. Every dead
    token is the same 404 and counts against the limiter; a blocked client gets no
    lookup at all. A member keeps a quiet idempotent answer for a used-up token, but
    never for a revoked or expired one."""
    limiter, client, now = _limiter(request), _client(request), time.monotonic()
    if limiter.blocked(client, now):
        raise _Blocked
    invite = db.exec(
        select(models.SetlistInvite).where(models.SetlistInvite.token_hash == hash_token(token))
    ).first()
    setlist = db.get(models.Setlist, invite.setlist_id) if invite else None
    now_text = iso(utcnow())
    alive = (
        invite is not None
        and setlist is not None
        and setlist.deleted_at is None
        and invite.revoked_at is None
        and (invite.expires_at is None or invite.expires_at > now_text)
    )
    member = alive and db.get(models.SetlistMember, (setlist.id, me.id)) is not None
    used_up = alive and invite.max_uses is not None and invite.uses >= invite.max_uses
    if not alive or (used_up and not member):
        limiter.fail(client, now)
        raise access.not_found()
    return invite, setlist, bool(member)


@router.get("/invites/{token}")
def preview(token: str, request: Request, db: Db, me: CurrentUser):
    try:
        invite, setlist, member = _resolve(db, request, me, token)
    except _Blocked:
        return _too_many()
    owner = db.get(models.User, setlist.owner_id)
    songs = db.exec(
        select(func.count())
        .select_from(models.SetlistEntry)
        .where(
            models.SetlistEntry.setlist_id == setlist.id,
            col(models.SetlistEntry.removed_at).is_(None),
        )
    ).one()
    members = db.exec(
        select(func.count())
        .select_from(models.SetlistMember)
        .where(models.SetlistMember.setlist_id == setlist.id)
    ).one()
    return {
        "setlist_name": setlist.name,
        "owner_name": (owner.display_name or owner.email) if owner else None,
        "songs": songs,
        "members": members,
        "already_member": member,
    }


def _stage_member_joined(
    db: Session, setlist: models.Setlist, invite: models.SetlistInvite, me: models.User
) -> int:
    """Stage the member row for `setlist_ops.apply_change` (which bumps the version,
    appends `member_joined` and commits). Returns `affected`: the members already there."""
    others = db.exec(
        select(func.count())
        .select_from(models.SetlistMember)
        .where(models.SetlistMember.setlist_id == setlist.id)
    ).one()
    db.add(
        models.SetlistMember(
            setlist_id=setlist.id,
            user_id=me.id,
            role="member",
            via_invite_id=invite.id,
            last_seen_version=setlist.version + 1,  # joining is not news to the joiner
        )
    )
    return others


@router.post("/invites/{token}/accept")
def accept(token: str, request: Request, db: Db, me: CurrentUser):
    try:
        invite, setlist, member = _resolve(db, request, me, token)
    except _Blocked:
        return _too_many()
    if member:
        return {"setlist_id": setlist.id}
    # The use is claimed atomically, so two racing accepts cannot overshoot max_uses.
    claim = update(models.SetlistInvite).where(col(models.SetlistInvite.id) == invite.id)
    if invite.max_uses is not None:
        claim = claim.where(col(models.SetlistInvite.uses) < invite.max_uses)
    claimed = db.exec(claim.values(uses=models.SetlistInvite.uses + 1))  # type: ignore[call-overload]
    if claimed.rowcount != 1:
        db.rollback()
        _limiter(request).fail(_client(request), time.monotonic())
        raise access.not_found()
    try:
        affected = _stage_member_joined(db, setlist, invite, me)
        setlist_ops.apply_change(
            db, setlist, me, "member_joined",
            {"user_id": me.id, "via_invite_id": invite.id}, affected,
        )
    except IntegrityError:  # the same user raced themselves: they are already a member
        db.rollback()
    return {"setlist_id": setlist.id}


# the page: /join/<token> ----------------------------------------------------------------

_JOIN_PAGE = Path(__file__).resolve().parents[4] / "web" / "join.html"
_NO_STORE = {"Cache-Control": "no-store"}


@page_router.get("/join/{token}")
def join_page(token: str, request: Request, db: Db) -> Response:
    """Signed out: through Google and back to this very path (`return_to`). Signed in:
    the static page, identical for a live and a dead token -- it learns the truth from
    the API, so this route cannot be used to probe tokens. A GET never joins."""
    if optional_session(request, db) is None:
        return RedirectResponse(
            f"/signin.html?return_to=/join/{quote(token, safe='')}",
            status_code=302,
            headers=_NO_STORE,
        )
    settings = request.app.state.settings
    page = Path(settings.web_dir) / "join.html" if settings.web_dir else _JOIN_PAGE
    return FileResponse(page, headers=_NO_STORE)

