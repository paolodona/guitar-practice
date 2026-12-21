"""The confirm protocol (docs/09 task 3.3).

A destructive edit to a shared setlist must not land silently. The server counts the
people it would touch *now*; if that count is above zero and the request body does not
carry `confirm_affected` equal to it, the answer is 409

    {"error": "confirm", "affected": n, "names": [<=5], "message": "Removing 'X' affects 3 people"}

and nothing is written. The client shows the message and resends with the number it was
told. A stale number (someone joined in between) gets 409 again with the new count, so a
confirmation is only ever valid for the state the person actually saw.

Counting rules: removals and deletions count the members other than the actor; a default
change counts the members (other than the actor) with no override for a changed field,
because an override is exactly what shields a member from the default moving.
"""

from __future__ import annotations

from collections.abc import Iterable

from pydantic import BaseModel
from sqlmodel import Session, select

from .db.models import Setlist, SetlistEntry, SetlistMember, Song, User, UserEntryOverride
from .errors import ApiError

NAMES_SHOWN = 5
OVERRIDE_FIELDS = ("shift", "tempo_pct", "gain_db")


class ConfirmBody(BaseModel):
    """Mixed into every destructive request body."""

    confirm_affected: int | None = None


def _users(db: Session, user_ids: Iterable[str]) -> list[User]:
    ids = list(user_ids)
    if not ids:
        return []
    rows = db.exec(select(User).where(User.id.in_(ids))).all()
    return sorted(rows, key=lambda u: _label(u).lower())


def _label(user: User) -> str:
    return user.display_name or user.email


label = _label  # public alias for routers


def other_members(db: Session, setlist_id: str, actor_id: str) -> list[User]:
    """Removals and deletions: every member except the person doing it."""
    ids = db.exec(
        select(SetlistMember.user_id).where(
            SetlistMember.setlist_id == setlist_id, SetlistMember.user_id != actor_id
        )
    ).all()
    return _users(db, ids)


def members_without_override(
    db: Session, setlist_id: str, song_id: str, actor_id: str, fields: Iterable[str]
) -> list[User]:
    """Default change: members (not the actor) lacking an override for at least one of
    the changed `fields` (`shift`, `tempo_pct`, `gain_db`) on this song."""
    fields = list(fields)
    unaffected_everywhere: list[str] = []
    members = [u.id for u in other_members(db, setlist_id, actor_id)]
    overrides = {
        o.user_id: o
        for o in db.exec(
            select(UserEntryOverride).where(
                UserEntryOverride.setlist_id == setlist_id,
                UserEntryOverride.song_id == song_id,
            )
        )
    }
    for uid in members:
        o = overrides.get(uid)
        if o is not None and all(getattr(o, f) is not None for f in fields):
            unaffected_everywhere.append(uid)
    return _users(db, [m for m in members if m not in unaffected_everywhere])


def song_delete_audience(db: Session, song: Song, actor_id: str) -> list[User]:
    """Members, other than the actor, of every live setlist holding a live entry for the song."""
    ids = db.exec(
        select(SetlistMember.user_id)
        .join(Setlist, Setlist.id == SetlistMember.setlist_id)
        .join(SetlistEntry, SetlistEntry.setlist_id == Setlist.id)
        .where(
            SetlistEntry.song_id == song.id,
            SetlistEntry.removed_at.is_(None),
            Setlist.deleted_at.is_(None),
            SetlistMember.user_id != actor_id,
        )
        .distinct()
    ).all()
    return _users(db, ids)


def member_removal_audience(
    db: Session, setlist_id: str, member_id: str, actor_id: str
) -> list[User]:
    """Removing a member affects that member, unless they are removing themselves."""
    if member_id == actor_id:
        return []
    return _users(db, [member_id])


def require_confirm(people: list[User], confirm_affected: int | None, subject: str) -> int:
    """Return the affected count, or raise the 409 `confirm`. `subject` is the start of the
    message, e.g. "Removing 'X'"."""
    n = len(people)
    if n > 0 and confirm_affected != n:
        noun = "person" if n == 1 else "people"
        raise ApiError(
            409,
            "confirm",
            affected=n,
            names=[_label(u) for u in people[:NAMES_SHOWN]],
            message=f"{subject} affects {n} {noun}",
        )
    return n
