"""Authorization: one module, one table (docs/09 section 3.4).

Pure functions of `(db, user, id)`; every router calls them and nothing else decides
who may see what. Every denial is the same 404 `not_found`, whether the resource is
missing or merely not yours, so a probe cannot tell the two apart.

Song readability is *derived*, never stored: I own the song, or a live entry for it sits
in a non-deleted setlist I am currently a member of. Leaving a setlist, removing an entry
or deleting the setlist therefore closes access on the next request with nothing to
clean up. Soft-deleted songs are hidden from everyone, their owner included.
"""

from __future__ import annotations

from sqlalchemy import exists
from sqlmodel import Session, select

from .db.models import (
    Rep,
    Section,
    Setlist,
    SetlistEntry,
    SetlistMember,
    Song,
    User,
)
from .errors import ApiError


def not_found() -> ApiError:
    return ApiError(404, "not_found")


# setlists -------------------------------------------------------------------


def _is_member(db: Session, user: User, setlist_id: str) -> bool:
    return db.get(SetlistMember, (setlist_id, user.id)) is not None


def get_member_setlist(db: Session, user: User, setlist_id: str) -> Setlist:
    """setlist: read; also my overrides, leave, mark changes seen (any member)."""
    setlist = db.get(Setlist, setlist_id)
    if setlist is None or setlist.deleted_at is not None or not _is_member(db, user, setlist_id):
        raise not_found()
    return setlist


def get_owned_setlist(db: Session, user: User, setlist_id: str) -> Setlist:
    """setlist: metadata, entries, order, defaults, invites, remove a member, delete."""
    setlist = get_member_setlist(db, user, setlist_id)
    if setlist.owner_id != user.id:
        raise not_found()
    return setlist


# songs ----------------------------------------------------------------------


def _readable_through_setlist(user: User):
    """EXISTS: a live entry for `Song.id` in a non-deleted setlist `user` belongs to."""
    return exists().where(
        SetlistEntry.song_id == Song.id,
        SetlistEntry.removed_at.is_(None),
        Setlist.id == SetlistEntry.setlist_id,
        Setlist.deleted_at.is_(None),
        SetlistMember.setlist_id == Setlist.id,
        SetlistMember.user_id == user.id,
    )


def _readable_songs(user: User):
    """A SELECT of the songs `user` can read."""
    return select(Song).where(
        Song.deleted_at.is_(None),
        (Song.owner_id == user.id) | _readable_through_setlist(user),
    )


def get_readable_song(db: Session, user: User, song_id: str) -> Song:
    """song: read (metadata, audio, peaks, renders, beats). Also the gate for writing my
    own sections, cues and settings, which need the song to be readable *now*."""
    song = db.exec(_readable_songs(user).where(Song.id == song_id)).first()
    if song is None:
        raise not_found()
    return song


def get_owned_song(db: Session, user: User, song_id: str) -> Song:
    """song: edit declarations / replace audio / delete. Owner only."""
    song = get_readable_song(db, user, song_id)
    if song.owner_id != user.id:
        raise not_found()
    return song


def require_blob_readable(db: Session, user: User, sha256: str) -> None:
    """blob bytes and `/renders/{key}`: readable if any song I can read references it."""
    row = db.exec(_readable_songs(user).where(Song.blob_sha256 == sha256)).first()
    if row is None:
        raise not_found()


# private per-user rows ------------------------------------------------------


def require_self(user: User, owner_user_id: str) -> None:
    """reps: read, and agent WS / device toggles: the row or session is mine, full stop.
    Nobody else, owners included, ever sees another user's reps."""
    if owner_user_id != user.id:
        raise not_found()


def require_rep_append(db: Session, user: User, song_id: str, section_key: str) -> Song:
    """reps: append. I can read the song, and `section_key` is one of my sections for it
    or a key already in my ledger (a deleted section's key keeps working)."""
    song = get_readable_song(db, user, song_id)
    in_sections = db.exec(
        select(Section.id).where(
            Section.user_id == user.id, Section.song_id == song_id, Section.key == section_key
        )
    ).first()
    if in_sections is None:
        in_ledger = db.exec(
            select(Rep.id).where(
                Rep.user_id == user.id, Rep.song_id == song_id, Rep.section_key == section_key
            )
        ).first()
        if in_ledger is None:
            raise not_found()
    return song
