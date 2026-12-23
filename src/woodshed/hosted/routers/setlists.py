"""Setlists router (docs/09 section 4.3, tasks 3.1 and 3.3): CRUD, entries, order.

Only the owner mutates (a member or stranger gets 404, `access.py`). Every mutation is
`setlist_ops`; the destructive ones go through the confirm protocol (`confirm.py`).
Task 3.4 / 3.6 (backend) are appended below: `my-overrides` (any member, private, no version
bump), the members list / leave / owner-removes, the changes feed and `seen`. Invites live in
`invites.py`.
"""

from __future__ import annotations

import json
from datetime import date as date_type
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import AfterValidator, BaseModel, Field
from sqlmodel import Session, select

from .. import access, confirm, setlist_ops
from ..auth.deps import CurrentUser, Db, require_same_origin
from ..confirm import ConfirmBody
from ..db import models
from ..db.models import Setlist, SetlistEntry, SetlistMember, Song, User, UserEntryOverride
from ..errors import ApiError
from .songs import _playback

router = APIRouter(
    prefix="/setlists", tags=["setlists"], dependencies=[Depends(require_same_origin)]
)

Shift = Annotated[int | None, Field(ge=-6, le=6)]
TempoPct = Annotated[float | None, Field(ge=25, le=150)]
GainDb = Annotated[float | None, Field(ge=-24, le=24)]
#: Full plays of each song that make it gig-ready; None = the default (`gig.RUNS_TARGET`).
RunsTarget = Annotated[int | None, Field(ge=1, le=200)]


def _iso_date(text: str | None) -> str | None:
    """The gig date, stored as YYYY-MM-DD; "" clears it."""
    return date_type.fromisoformat(text).isoformat() if text else None


GigDate = Annotated[str | None, AfterValidator(_iso_date)]


class Guarded(ConfirmBody):
    expected_version: int | None = None


class SetlistCreate(BaseModel):
    name: str = Field(min_length=1)
    tuning: str | None = None
    date: GigDate = None
    venue: str | None = None
    notes: str | None = None


class SetlistPatch(Guarded):
    name: str | None = Field(default=None, min_length=1)
    tuning: str | None = None
    date: GigDate = None
    venue: str | None = None
    notes: str | None = None
    runs_target: RunsTarget = None


class EntryAdd(BaseModel):
    song_id: str
    position: int | None = Field(default=None, ge=0)
    default_shift: Shift = None
    default_tempo_pct: TempoPct = None
    default_gain_db: GainDb = None
    expected_version: int


class EntryPatch(Guarded):
    default_shift: Shift = None
    default_tempo_pct: TempoPct = None
    default_gain_db: GainDb = None


class OrderPut(BaseModel):
    entry_ids: list[str]
    expected_version: int


def _entry_json(e: SetlistEntry, song: Song | None, mine: dict | None = None) -> dict:
    """`mine` (the caller's resolved playback) is added by the dashboard payload only; the
    entry mutation responses carry the owner-facing defaults alone."""
    return {
        **(mine or {}),
        "id": e.id,
        "song_id": e.song_id,
        "title": song.title if song else None,
        "artist": song.artist if song else None,
        "position": e.position,
        "default_shift": e.default_shift,
        "default_tempo_pct": e.default_tempo_pct,
        "default_gain_db": e.default_gain_db,
    }


def _my_playback(db: Session, user: User, setlist: Setlist, song: Song,
                 entry: SetlistEntry) -> dict:
    """What THIS caller gets for the entry: override > entry default > derived."""
    shift, tempo_pct, gain_db, _ = _playback(db, user, song, (setlist, entry))
    mine = db.get(UserEntryOverride, (user.id, setlist.id, song.id))
    return {
        "shift": shift,
        "tempo_pct": tempo_pct,
        "gain_db": gain_db,
        "my_override": {
            "shift": mine.shift if mine else None,
            "tempo_pct": mine.tempo_pct if mine else None,
            "gain_db": mine.gain_db if mine else None,
        },
    }


def _setlist_json(db, setlist: Setlist, user: User) -> dict:
    members = db.exec(select(SetlistMember).where(SetlistMember.setlist_id == setlist.id)).all()
    owner = db.get(User, setlist.owner_id)
    entries = []
    for e in setlist_ops.live_entries(db, setlist.id):
        song = db.get(Song, e.song_id)
        if song is not None and song.deleted_at is None:
            entries.append(_entry_json(e, song, _my_playback(db, user, setlist, song, e)))
    return {
        "id": setlist.id,
        "name": setlist.name,
        "tuning": setlist.tuning,
        "date": setlist.date,
        "venue": setlist.venue,
        "notes": setlist.notes,
        "runs_target": setlist.runs_target,
        "version": setlist.version,
        "role": "owner" if setlist.owner_id == user.id else "member",
        "owner": {"id": owner.id, "display_name": owner.display_name or owner.email},
        "member_count": len(members),
        "entries": entries,
    }


@router.get("")
def list_setlists(db: Db, user: CurrentUser) -> list[dict]:
    rows = db.exec(
        select(Setlist)
        .join(SetlistMember, SetlistMember.setlist_id == Setlist.id)
        .where(SetlistMember.user_id == user.id, Setlist.deleted_at.is_(None))
        .order_by(Setlist.created_at, Setlist.id)
    ).all()
    out = []
    for s in rows:
        full = _setlist_json(db, s, user)
        row = {k: full[k] for k in ("id", "name", "role", "owner", "member_count", "version")}
        row["unseen_changes"] = _unseen(db, s, user)
        out.append(row)
    return out


@router.post("", status_code=201)
def create_setlist(body: SetlistCreate, db: Db, user: CurrentUser) -> dict:
    setlist = setlist_ops.create_setlist(db, user, body.model_dump())
    return _setlist_json(db, setlist, user)


@router.get("/{setlist_id}")
def get_setlist(setlist_id: str, db: Db, user: CurrentUser) -> dict:
    return _setlist_json(db, access.get_member_setlist(db, user, setlist_id), user)


@router.patch("/{setlist_id}")
def patch_setlist(setlist_id: str, body: SetlistPatch, db: Db, user: CurrentUser) -> dict:
    setlist = access.get_owned_setlist(db, user, setlist_id)
    sent = body.model_fields_set
    changes = {k: getattr(body, k) for k in setlist_ops.METADATA_FIELDS if k in sent}
    if changes.get("name", "") is None:
        changes.pop("name")
    setlist_ops.update_metadata(db, setlist, user, changes, body.confirm_affected,
                                body.expected_version)
    return _setlist_json(db, setlist, user)


@router.delete("/{setlist_id}")
def delete_setlist(setlist_id: str, db: Db, user: CurrentUser,
                   body: Guarded | None = None) -> dict:
    setlist = access.get_owned_setlist(db, user, setlist_id)
    body = body or Guarded()
    setlist_ops.delete_setlist(db, setlist, user, body.confirm_affected, body.expected_version)
    return {"ok": True, "version": setlist.version}


@router.post("/{setlist_id}/entries", status_code=201)
def add_entry(setlist_id: str, body: EntryAdd, db: Db, user: CurrentUser) -> dict:
    setlist = access.get_owned_setlist(db, user, setlist_id)
    defaults = {k: getattr(body, k) for k in setlist_ops.ENTRY_FIELDS}
    entry = setlist_ops.add_entry(db, setlist, user, body.song_id, body.position, defaults,
                                  body.expected_version)
    return {**_entry_json(entry, db.get(Song, entry.song_id)), "version": setlist.version}


@router.patch("/{setlist_id}/entries/{entry_id}")
def patch_entry(setlist_id: str, entry_id: str, body: EntryPatch, db: Db,
                user: CurrentUser) -> dict:
    setlist = access.get_owned_setlist(db, user, setlist_id)
    changes = {k: getattr(body, k) for k in setlist_ops.ENTRY_FIELDS if k in body.model_fields_set}
    entry = setlist_ops.update_entry_defaults(db, setlist, user, entry_id, changes,
                                              body.confirm_affected, body.expected_version)
    return {**_entry_json(entry, db.get(Song, entry.song_id)), "version": setlist.version}


@router.delete("/{setlist_id}/entries/{entry_id}")
def delete_entry(setlist_id: str, entry_id: str, db: Db, user: CurrentUser,
                 body: Guarded | None = None) -> dict:
    setlist = access.get_owned_setlist(db, user, setlist_id)
    body = body or Guarded()
    setlist_ops.remove_entry(db, setlist, user, entry_id, body.confirm_affected,
                             body.expected_version)
    return {"ok": True, "version": setlist.version}


@router.put("/{setlist_id}/order")
def put_order(setlist_id: str, body: OrderPut, db: Db, user: CurrentUser) -> dict:
    setlist = access.get_owned_setlist(db, user, setlist_id)
    setlist_ops.reorder(db, setlist, user, body.entry_ids, body.expected_version)
    return _setlist_json(db, setlist, user)


# per-user overrides (task 3.4) -------------------------------------------------------------


class OverridePut(BaseModel):
    """Only the fields the request names change; an explicit null clears that field."""

    shift: Shift = None
    tempo_pct: TempoPct = None
    gain_db: GainDb = None


@router.put("/{setlist_id}/my-overrides/{song_id}")
def put_my_overrides(setlist_id: str, song_id: str, body: OverridePut, db: Db,
                     user: CurrentUser) -> dict:
    """Any member, for themselves. Private: no version bump, no change row, nobody else is told."""
    setlist = access.get_member_setlist(db, user, setlist_id)
    entry = next((e for e in setlist_ops.live_entries(db, setlist.id) if e.song_id == song_id),
                 None)
    song = db.get(Song, song_id)
    if entry is None or song is None or song.deleted_at is not None:
        raise access.not_found()
    row = db.get(UserEntryOverride, (user.id, setlist.id, song_id))
    if row is None:
        row = UserEntryOverride(user_id=user.id, setlist_id=setlist.id, song_id=song_id)
    for k in body.model_fields_set:
        setattr(row, k, getattr(body, k))
    row.updated_at = models.now_iso()
    if row.shift is None and row.tempo_pct is None and row.gain_db is None:
        if db.get(UserEntryOverride, (user.id, setlist.id, song_id)) is not None:
            db.delete(row)
    else:
        db.add(row)
    db.commit()
    return {"song_id": song_id, **_my_playback(db, user, setlist, song, entry)}


# members (task 3.6, backend) ---------------------------------------------------------------


def _label(user: User | None) -> str:
    return (user.display_name or user.email) if user else "someone"


@router.get("/{setlist_id}/members")
def list_members(setlist_id: str, db: Db, user: CurrentUser) -> list[dict]:
    setlist = access.get_member_setlist(db, user, setlist_id)
    rows = db.exec(
        select(SetlistMember, User)
        .join(User, User.id == SetlistMember.user_id)
        .where(SetlistMember.setlist_id == setlist.id)
        .order_by(SetlistMember.joined_at, SetlistMember.user_id)
    ).all()
    return [
        {"user_id": u.id, "display_name": _label(u), "role": m.role, "joined_at": m.joined_at,
         "me": u.id == user.id}
        for m, u in rows
    ]


@router.delete("/{setlist_id}/members/{member_id}")
def remove_member(setlist_id: str, member_id: str, db: Db, user: CurrentUser,
                  body: Guarded | None = None) -> dict:
    """Self = leave (any member but the owner, who must delete the setlist instead);
    anyone else = the owner removes them, through the confirm protocol."""
    body = body or Guarded()
    setlist = access.get_member_setlist(db, user, setlist_id)
    leaving = member_id == user.id
    if leaving and setlist.owner_id == user.id:
        raise ApiError(400, "owner_cannot_leave",
                       message="the owner cannot leave; delete the setlist instead")
    if not leaving:
        setlist = access.get_owned_setlist(db, user, setlist_id)
    target = db.get(SetlistMember, (setlist.id, member_id))
    if target is None:
        raise access.not_found()
    setlist_ops.check_version(setlist, body.expected_version)
    who = db.get(User, member_id)
    affected = confirm.require_confirm(
        confirm.member_removal_audience(db, setlist.id, member_id, user.id),
        body.confirm_affected, f"Removing {_label(who)}")
    db.delete(target)  # their overrides stay: keyed by song, they come back on re-join
    setlist_ops.apply_change(
        db, setlist, user, "member_left" if leaving else "member_removed",
        {"user_id": member_id, "name": _label(who)}, affected)
    return {"ok": True, "version": setlist.version}


# changes feed and the unseen notice (tasks 3.5 / 3.6) ---------------------------------------


def _summary(kind: str, actor: str, p: dict[str, Any]) -> str:
    title = p.get("title") or "a song"
    if kind == "entry_added":
        return f"{actor} added '{title}'"
    if kind == "entry_removed":
        return f"{actor} removed '{title}'"
    if kind == "reordered":
        return f"{actor} reordered the setlist"
    if kind == "defaults_changed":
        return f"{actor} changed the defaults of '{title}'"
    if kind == "renamed":
        to = p.get("to") or {}
        return (f"{actor} renamed the setlist to '{to['name']}'" if "name" in to
                else f"{actor} updated the setlist details")
    if kind == "tuning_changed":
        return f"{actor} changed the tuning to {(p.get('to') or {}).get('tuning') or 'none'}"
    if kind == "member_joined":
        return f"{actor} joined"
    if kind == "member_left":
        return f"{actor} left"
    if kind == "member_removed":
        return f"{actor} removed {p.get('name') or 'a member'}"
    if kind == "deleted":
        return f"{actor} deleted the setlist"
    return f"{actor} changed the setlist"


def _change_rows(db: Session, setlist_id: str, since_version: int, exclude_actor: str | None):
    stmt = (
        select(models.SetlistChange)
        .where(models.SetlistChange.setlist_id == setlist_id,
               models.SetlistChange.version > since_version)
        .order_by(models.SetlistChange.seq)
    )
    if exclude_actor is not None:
        stmt = stmt.where(models.SetlistChange.actor_id != exclude_actor)
    out = []
    for c in db.exec(stmt):
        actor = db.get(User, c.actor_id)
        payload = json.loads(c.payload_json) if c.payload_json else {}
        out.append({
            "seq": c.seq,
            "version": c.version,
            "kind": c.kind,
            "actor": {"id": c.actor_id, "display_name": _label(actor)},
            "summary": _summary(c.kind, _label(actor), payload),
            "payload": payload,
            "affected_members": c.affected_members,
            "created_at": c.created_at,
        })
    return out


def _unseen(db: Session, setlist: Setlist, user: User) -> list[dict]:
    me = db.get(SetlistMember, (setlist.id, user.id))
    return _change_rows(db, setlist.id, me.last_seen_version if me else 0, user.id)


@router.get("/{setlist_id}/changes")
def get_changes(setlist_id: str, db: Db, user: CurrentUser, since_version: int = 0) -> dict:
    setlist = access.get_member_setlist(db, user, setlist_id)
    return {"version": setlist.version,
            "changes": _change_rows(db, setlist.id, since_version, None)}


class SeenBody(BaseModel):
    version: int = Field(ge=0)


@router.post("/{setlist_id}/seen")
def mark_seen(setlist_id: str, body: SeenBody, db: Db, user: CurrentUser) -> dict:
    """Any member. Monotonic and capped at the current version; not itself a change."""
    setlist = access.get_member_setlist(db, user, setlist_id)
    me = db.get(SetlistMember, (setlist.id, user.id))
    me.last_seen_version = max(me.last_seen_version, min(body.version, setlist.version))
    db.add(me)
    db.commit()
    return {"last_seen_version": me.last_seen_version, "version": setlist.version}
