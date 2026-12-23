"""Setlist mutations (docs/09 task 3.1): the owner's add / remove / reorder / defaults /
metadata / delete, all LIVE for every member.

Every mutation here is ONE transaction that does three things: write the change,
`version += 1`, and append one `setlist_changes` row carrying `affected_members`
(`apply_change`, the single commit point). Checks run before any write, in a fixed
order: stale version (409 `stale`), then the confirm protocol (409 `confirm`), so a
refused request leaves nothing behind.

`apply_change` is also the one seam for publishing: callbacks registered with
`add_post_commit` run after the commit, with a `ChangeEvent`. Task 3.5 hangs the live
hub there; nothing in this module knows about sockets.

Entries are soft-deleted (`removed_at`); a member's override is keyed by song, not entry,
so removing and re-adding a song brings their override back.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from sqlmodel import Session, select

from . import confirm
from .db import models
from .db.models import Setlist, SetlistEntry, SetlistMember, Song, User, now_iso
from .errors import ApiError

ENTRY_FIELDS = ("default_shift", "default_tempo_pct", "default_gain_db")
_OVERRIDE_OF = {"default_shift": "shift", "default_tempo_pct": "tempo_pct",
                "default_gain_db": "gain_db"}
METADATA_FIELDS = ("name", "tuning", "date", "venue", "notes", "runs_target")


# post-commit seam -----------------------------------------------------------


@dataclass
class ChangeEvent:
    setlist_id: str
    version: int
    kind: str
    actor_id: str
    affected_members: int
    payload: dict[str, Any] = field(default_factory=dict)


_post_commit: list[Callable[[ChangeEvent], None]] = []


def add_post_commit(callback: Callable[[ChangeEvent], None]) -> Callable[[ChangeEvent], None]:
    _post_commit.append(callback)
    return callback


def remove_post_commit(callback: Callable[[ChangeEvent], None]) -> None:
    if callback in _post_commit:
        _post_commit.remove(callback)


def apply_change(
    db: Session,
    setlist: Setlist,
    actor: User,
    kind: str,
    payload: dict[str, Any],
    affected: int = 0,
    *,
    commit: bool = True,
) -> ChangeEvent:
    """Bump the version, append the change row and COMMIT everything the caller staged.

    `commit=False` only flushes and does not publish: the caller commits once, then hands each
    event to `publish`. It exists for the one request that changes several setlists at once
    (deleting a song), which must be a single transaction."""
    setlist.version += 1
    setlist.updated_at = now_iso()
    db.add(setlist)
    db.add(
        models.SetlistChange(
            setlist_id=setlist.id,
            version=setlist.version,
            actor_id=actor.id,
            kind=kind,
            payload_json=json.dumps(payload, sort_keys=True),
            affected_members=affected,
        )
    )
    event = ChangeEvent(setlist.id, setlist.version, kind, actor.id, affected, payload)
    if commit:
        db.commit()
        publish(event)
    else:
        db.flush()
    return event


def publish(event: ChangeEvent) -> None:
    for callback in list(_post_commit):
        callback(event)


def check_version(setlist: Setlist, expected: int | None) -> None:
    if expected is not None and expected != setlist.version:
        raise ApiError(409, "stale", version=setlist.version)


# reading --------------------------------------------------------------------


def live_entries(db: Session, setlist_id: str) -> list[SetlistEntry]:
    return list(
        db.exec(
            select(SetlistEntry)
            .where(SetlistEntry.setlist_id == setlist_id, SetlistEntry.removed_at.is_(None))
            .order_by(SetlistEntry.position, SetlistEntry.added_at)
        )
    )


def _live_entry(db: Session, setlist: Setlist, entry_id: str) -> SetlistEntry:
    entry = db.get(SetlistEntry, entry_id)
    if entry is None or entry.setlist_id != setlist.id or entry.removed_at is not None:
        raise ApiError(404, "not_found")
    return entry


def _compact(entries: list[SetlistEntry], db: Session) -> None:
    for i, e in enumerate(entries):
        if e.position != i:
            e.position = i
            db.add(e)


# mutations ------------------------------------------------------------------


def create_setlist(db: Session, owner: User, data: dict[str, Any]) -> Setlist:
    setlist = Setlist(owner_id=owner.id, **data)
    db.add(setlist)
    db.flush()
    db.add(SetlistMember(setlist_id=setlist.id, user_id=owner.id, role="owner"))
    db.commit()
    return setlist


def add_entry(
    db: Session, setlist: Setlist, actor: User, song_id: str, position: int | None,
    defaults: dict[str, Any], expected_version: int | None,
) -> SetlistEntry:
    check_version(setlist, expected_version)
    song = db.exec(
        select(Song).where(Song.id == song_id, Song.owner_id == actor.id, Song.deleted_at.is_(None))
    ).first()
    if song is None:
        raise ApiError(400, "not_your_song", message="you can only add your own songs")
    entries = live_entries(db, setlist.id)
    if any(e.song_id == song_id for e in entries):
        raise ApiError(409, "duplicate", message="that song is already in the setlist")
    at = len(entries) if position is None else max(0, min(position, len(entries)))
    entry = SetlistEntry(setlist_id=setlist.id, song_id=song_id, position=at,
                         added_by=actor.id, **defaults)
    entries.insert(at, entry)
    db.add(entry)
    _compact(entries, db)
    apply_change(db, setlist, actor, "entry_added",
                 {"entry_id": entry.id, "song_id": song_id, "title": song.title, "position": at})
    return entry


def remove_entry(
    db: Session, setlist: Setlist, actor: User, entry_id: str,
    confirm_affected: int | None, expected_version: int | None,
) -> None:
    check_version(setlist, expected_version)
    entry = _live_entry(db, setlist, entry_id)
    song = db.get(Song, entry.song_id)
    title = song.title if song else "this song"
    affected = confirm.require_confirm(
        confirm.other_members(db, setlist.id, actor.id), confirm_affected, f"Removing '{title}'")
    entry.removed_at = now_iso()
    db.add(entry)
    _compact([e for e in live_entries(db, setlist.id) if e.id != entry.id], db)
    apply_change(db, setlist, actor, "entry_removed",
                 {"entry_id": entry.id, "song_id": entry.song_id, "title": title}, affected)


def update_entry_defaults(
    db: Session, setlist: Setlist, actor: User, entry_id: str, changes: dict[str, Any],
    confirm_affected: int | None, expected_version: int | None,
) -> SetlistEntry | None:
    """`changes` holds only the fields the request named (None clears). Returns the entry."""
    check_version(setlist, expected_version)
    entry = _live_entry(db, setlist, entry_id)
    changed = {k: v for k, v in changes.items() if getattr(entry, k) != v}
    if not changed:
        return entry
    song = db.get(Song, entry.song_id)
    title = song.title if song else "this song"
    people = confirm.members_without_override(
        db, setlist.id, entry.song_id, actor.id, [_OVERRIDE_OF[k] for k in changed])
    affected = confirm.require_confirm(
        people, confirm_affected, f"Changing the defaults of '{title}'")
    before = {k: getattr(entry, k) for k in changed}
    for k, v in changed.items():
        setattr(entry, k, v)
    db.add(entry)
    apply_change(db, setlist, actor, "defaults_changed",
                 {"entry_id": entry.id, "song_id": entry.song_id, "title": title,
                  "from": before, "to": changed},
                 affected)
    return entry


def reorder(
    db: Session, setlist: Setlist, actor: User, entry_ids: list[str], expected_version: int | None,
) -> None:
    check_version(setlist, expected_version)
    entries = live_entries(db, setlist.id)
    live = {e.id: e for e in entries}
    if len(entry_ids) != len(set(entry_ids)) or set(entry_ids) != set(live):
        missing = sorted(set(live) - set(entry_ids))
        extra = sorted(set(entry_ids) - set(live))
        raise ApiError(400, "bad_order", message="entry_ids must be exactly the live entries, "
                       "each once", missing=missing, extra=extra)
    for i, eid in enumerate(entry_ids):
        live[eid].position = i
        db.add(live[eid])
    apply_change(db, setlist, actor, "reordered", {"entry_ids": list(entry_ids)})


def update_metadata(
    db: Session, setlist: Setlist, actor: User, changes: dict[str, Any],
    confirm_affected: int | None, expected_version: int | None,
) -> bool:
    """Returns False when nothing changed (no version bump, no change row)."""
    check_version(setlist, expected_version)
    changed = {k: v for k, v in changes.items() if getattr(setlist, k) != v}
    if not changed:
        return False
    affected = 0
    kind = "renamed"
    if "tuning" in changed:
        kind = "tuning_changed"
        affected = confirm.require_confirm(
            confirm.other_members(db, setlist.id, actor.id), confirm_affected,
            f"Changing the tuning of '{setlist.name}'")
    before = {k: getattr(setlist, k) for k in changed}
    for k, v in changed.items():
        setattr(setlist, k, v)
    apply_change(db, setlist, actor, kind, {"from": before, "to": changed}, affected)
    return True


def delete_setlist(
    db: Session, setlist: Setlist, actor: User, confirm_affected: int | None,
    expected_version: int | None,
) -> None:
    check_version(setlist, expected_version)
    affected = confirm.require_confirm(
        confirm.other_members(db, setlist.id, actor.id), confirm_affected,
        f"Deleting '{setlist.name}'")
    setlist.deleted_at = now_iso()
    apply_change(db, setlist, actor, "deleted", {"name": setlist.name}, affected)
