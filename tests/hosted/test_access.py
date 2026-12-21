"""docs/09 section 3.4, one row per rule, one table. Every denial is the same 404.

World (built once per test, in-memory SQLite):

* `owner` owns everything below; `member` is in setlist `S`; `ex_member` was in `S`
  and left (membership row gone); `stranger` is in nothing.
* `live_song`     : live entry in `S`.
* `removed_entry` : song whose only entry in `S` has `removed_at` set.
* `deleted_setlist`: setlist `D` (soft-deleted, owner + member rows intact) holding
  `in_deleted` through a live entry.
* `private_song`  : no entries anywhere.
* `gone_song`     : soft-deleted, though still in a live entry of `S`.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from sqlmodel import Session

from woodshed.hosted import access
from woodshed.hosted.db.models import (
    AudioBlob,
    Rep,
    Section,
    Setlist,
    SetlistEntry,
    SetlistMember,
    Song,
    User,
    now_iso,
)
from woodshed.hosted.errors import ApiError


@pytest.fixture
def db(engine):
    with Session(engine) as session:
        yield session


@pytest.fixture
def world(db: Session) -> SimpleNamespace:
    users = {
        name: User(google_sub=f"sub-{name}", email=f"{name}@example.com")
        for name in ("owner", "member", "stranger", "ex_member")
    }
    db.add_all(users.values())
    for sha in ("blob-live", "blob-removed", "blob-deleted-setlist", "blob-private"):
        db.add(AudioBlob(sha256=sha, bytes=1, ext="flac"))
    db.flush()
    owner = users["owner"]

    def song(title: str, sha: str, deleted: bool = False) -> Song:
        s = Song(
            owner_id=owner.id,
            title=title,
            blob_sha256=sha,
            deleted_at=now_iso() if deleted else None,
        )
        db.add(s)
        return s

    live = song("live", "blob-live")
    removed = song("removed", "blob-removed")
    in_deleted = song("in-deleted", "blob-deleted-setlist")
    private = song("private", "blob-private")
    gone = song("gone", "blob-live", deleted=True)
    s_list = Setlist(owner_id=owner.id, name="S")
    d_list = Setlist(owner_id=owner.id, name="D", deleted_at=now_iso())
    db.add_all([s_list, d_list])
    db.flush()

    for sl in (s_list, d_list):
        db.add(SetlistMember(setlist_id=sl.id, user_id=owner.id, role="owner"))
        db.add(SetlistMember(setlist_id=sl.id, user_id=users["member"].id, role="member"))
    # ex_member joined and left: the row is deleted, so there is simply no row.
    for pos, (sl, sg, gone_at) in enumerate(
        [
            (s_list, live, None),
            (s_list, removed, now_iso()),
            (s_list, gone, None),
            (d_list, in_deleted, None),
        ]
    ):
        db.add(
            SetlistEntry(
                setlist_id=sl.id, song_id=sg.id, position=pos, added_by=owner.id, removed_at=gone_at
            )
        )
    # member's ledger knows a key whose section was deleted; stranger's ledger is theirs.
    db.add(
        Section(user_id=users["member"].id, song_id=live.id, key="k1", name="n", start_s=0, end_s=1)
    )
    for u, key in (("member", "old"), ("owner", "owners-key")):
        db.add(
            Rep(id=f"rep-{u}", user_id=users[u].id, song_id=live.id, section_key=key,
                t=now_iso(), speed=1.0)
        )
    db.commit()
    return SimpleNamespace(
        **users, live_song=live, removed_entry=removed, in_deleted=in_deleted,
        private_song=private, gone_song=gone, setlist=s_list, deleted_setlist=d_list,
    )


ACTORS = ("owner", "member", "stranger", "ex_member")


def denied(fn) -> bool:
    try:
        fn()
    except ApiError as e:
        assert (e.status, e.body["error"]) == (404, "not_found")
        return True
    return False


# (rule, check(db, user, w), allowed actors)
RULES = [
    # song: read
    ("song read: live entry", lambda d, u, w: access.get_readable_song(d, u, w.live_song.id),
     {"owner", "member"}),
    ("song read: removed entry", lambda d, u, w: access.get_readable_song(d, u, w.removed_entry.id),
     {"owner"}),
    ("song read: deleted setlist", lambda d, u, w: access.get_readable_song(d, u, w.in_deleted.id),
     {"owner"}),
    ("song read: no entries", lambda d, u, w: access.get_readable_song(d, u, w.private_song.id),
     {"owner"}),
    ("song read: soft-deleted song", lambda d, u, w: access.get_readable_song(d, u, w.gone_song.id),
     set()),
    ("song read: unknown id", lambda d, u, w: access.get_readable_song(d, u, "nope"), set()),
    # song: edit / replace audio / delete
    ("song edit: live entry", lambda d, u, w: access.get_owned_song(d, u, w.live_song.id),
     {"owner"}),
    ("song edit: soft-deleted", lambda d, u, w: access.get_owned_song(d, u, w.gone_song.id),
     set()),
    # blob bytes, /renders/{key}
    ("blob: via live entry", lambda d, u, w: access.require_blob_readable(d, u, "blob-live"),
     {"owner", "member"}),
    ("blob: via removed entry", lambda d, u, w: access.require_blob_readable(d, u, "blob-removed"),
     {"owner"}),
    ("blob: via deleted setlist",
     lambda d, u, w: access.require_blob_readable(d, u, "blob-deleted-setlist"), {"owner"}),
    ("blob: unknown", lambda d, u, w: access.require_blob_readable(d, u, "nope"), set()),
    # reps: append (section key is the member's own section, or already in their ledger)
    ("rep append: own section",
     lambda d, u, w: access.require_rep_append(d, u, w.live_song.id, "k1"), {"member"}),
    ("rep append: key in ledger only",
     lambda d, u, w: access.require_rep_append(d, u, w.live_song.id, "old"), {"member"}),
    ("rep append: other user's key",
     lambda d, u, w: access.require_rep_append(d, u, w.live_song.id, "owners-key"), {"owner"}),
    ("rep append: unknown key",
     lambda d, u, w: access.require_rep_append(d, u, w.live_song.id, "zzz"), set()),
    ("rep append: unreadable song",
     lambda d, u, w: access.require_rep_append(d, u, w.removed_entry.id, "k1"), set()),
    # reps: read
    ("reps read: owner's ledger", lambda d, u, w: access.require_self(u, w.owner.id), {"owner"}),
    ("reps read: member's ledger", lambda d, u, w: access.require_self(u, w.member.id),
     {"member"}),
    # setlist: read (member, owner included)
    ("setlist read", lambda d, u, w: access.get_member_setlist(d, u, w.setlist.id),
     {"owner", "member"}),
    ("setlist read: deleted", lambda d, u, w: access.get_member_setlist(d, u, w.deleted_setlist.id),
     set()),
    ("setlist read: unknown", lambda d, u, w: access.get_member_setlist(d, u, "nope"), set()),
    # setlist: owner-only
    ("setlist owner-only", lambda d, u, w: access.get_owned_setlist(d, u, w.setlist.id),
     {"owner"}),
    ("setlist owner-only: deleted",
     lambda d, u, w: access.get_owned_setlist(d, u, w.deleted_setlist.id), set()),
]

# Rows with an explicit per-actor expectation below need the rep-append world: the
# member's section/ledger is private, so only they pass; the owner passes their own key.
CASES = [
    pytest.param(rule, check, actor, actor in allowed, id=f"{rule}|{actor}")
    for rule, check, allowed in RULES
    for actor in ACTORS
]


@pytest.mark.parametrize(("rule", "check", "actor", "allowed"), CASES)
def test_access_table(db, world, rule, check, actor, allowed):
    user = getattr(world, actor)
    if denied(lambda: check(db, user, world)):
        assert not allowed, f"{actor} should pass: {rule}"
    else:
        assert allowed, f"{actor} should be 404: {rule}"


def test_ex_member_loses_access_when_membership_row_goes(db, world):
    """Access is derived per request: re-adding the row restores it, no other state."""
    assert denied(lambda: access.get_readable_song(db, world.ex_member, world.live_song.id))
    db.add(SetlistMember(setlist_id=world.setlist.id, user_id=world.ex_member.id, role="member"))
    db.commit()
    song = access.get_readable_song(db, world.ex_member, world.live_song.id)
    assert song.id == world.live_song.id


def test_denial_is_indistinguishable_from_missing(db, world):
    with pytest.raises(ApiError) as hidden:
        access.get_readable_song(db, world.stranger, world.live_song.id)
    with pytest.raises(ApiError) as missing:
        access.get_readable_song(db, world.stranger, "no-such-song")
    assert (hidden.value.status, hidden.value.body) == (missing.value.status, missing.value.body)
