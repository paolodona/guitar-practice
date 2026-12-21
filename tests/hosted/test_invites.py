"""Invites and join (docs/09 task 3.2): a setlist is shared by link only; anyone who
opens it signs in with Google and joins. The token is shown once and only its hash is
stored; failed lookups are rate limited; a GET never joins."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta

import pytest
from sqlmodel import Session, select

from woodshed.hosted.db import models
from woodshed.hosted.routers import invites as invites_module

ISO = "%Y-%m-%dT%H:%M:%SZ"


def _ago(**kw) -> str:
    return (datetime.now(UTC) - timedelta(**kw)).strftime(ISO)


@pytest.fixture
def world(engine, make_client, login):
    """Ada owns the setlist "Gig" (2 live entries, 1 removed); Bea and Cy are strangers."""

    def client_for(email: str):
        c = make_client()
        # The page route is wired in app.py; make the fixture independent of that.
        if not any(getattr(r, "path", "") == "/join/{token}" for r in c.app.routes):
            c.app.include_router(invites_module.page_router)
        uid, _ = login(c, email)
        return c, uid

    ada, ada_id = client_for("ada@example.com")
    bea, bea_id = client_for("bea@example.com")
    cy, cy_id = client_for("cy@example.com")
    with Session(engine) as db:
        db.get(models.User, ada_id).display_name = "Ada Lovelace"
        sl = models.Setlist(owner_id=ada_id, name="Gig", version=3)
        db.add(sl)
        db.flush()
        db.add(models.SetlistMember(setlist_id=sl.id, user_id=ada_id, role="owner"))
        songs = []
        for n in range(3):
            s = models.Song(owner_id=ada_id, title=f"S{n}")
            db.add(s)
            songs.append(s)
        db.flush()
        for pos, s in enumerate(songs):
            db.add(models.SetlistEntry(
                setlist_id=sl.id, song_id=s.id, position=pos, added_by=ada_id,
                removed_at=_ago(days=1) if pos == 2 else None,
            ))
        db.commit()
        sl_id = sl.id
    return {"ada": ada, "bea": bea, "cy": cy, "ada_id": ada_id, "bea_id": bea_id,
            "cy_id": cy_id, "setlist": sl_id, "engine": engine, "make_client": make_client,
            "login": login}


def _invite(world, **body):
    r = world["ada"].post(f"/api/v1/setlists/{world['setlist']}/invites", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def _token(created: dict) -> str:
    return created["url"].rsplit("/join/", 1)[1]


def _members(world) -> set[str]:
    with Session(world["engine"]) as db:
        return {m.user_id for m in db.exec(select(models.SetlistMember).where(
            models.SetlistMember.setlist_id == world["setlist"]))}


def _changes(world, kind=None):
    with Session(world["engine"]) as db:
        q = select(models.SetlistChange).where(
            models.SetlistChange.setlist_id == world["setlist"])
        rows = list(db.exec(q).all())
    return [r for r in rows if kind is None or r.kind == kind]


# creating, listing, revoking (owner) ---------------------------------------------------


def test_create_shows_token_once_and_stores_only_its_hash(world):
    created = _invite(world)
    token = _token(created)
    assert created["url"] == f"https://practice.test/join/{token}"
    assert len(token) >= 43  # secrets.token_urlsafe(32)
    with Session(world["engine"]) as db:
        row = db.exec(select(models.SetlistInvite)).one()
    assert row.token_hash == hashlib.sha256(token.encode()).hexdigest()
    assert token not in json.dumps(row.model_dump())
    # default expiry is 14 days
    exp = datetime.strptime(row.expires_at, ISO).replace(tzinfo=UTC)
    assert timedelta(days=13, hours=23) < exp - datetime.now(UTC) <= timedelta(days=14)
    # the list never repeats the token
    listed = world["ada"].get(f"/api/v1/setlists/{world['setlist']}/invites")
    assert listed.status_code == 200
    assert token not in listed.text
    assert listed.json()[0]["id"] == created["id"]


def test_only_the_owner_manages_invites(world):
    sl = world["setlist"]
    assert world["bea"].post(f"/api/v1/setlists/{sl}/invites", json={}).status_code == 404
    created = _invite(world)
    world["bea"].post(f"/api/v1/invites/{_token(created)}/accept")  # Bea becomes a member
    assert world["bea"].post(f"/api/v1/setlists/{sl}/invites", json={}).status_code == 404
    assert world["bea"].get(f"/api/v1/setlists/{sl}/invites").status_code == 404
    assert world["bea"].delete(
        f"/api/v1/setlists/{sl}/invites/{created['id']}").status_code == 404
    assert world["cy"].delete(
        f"/api/v1/setlists/{sl}/invites/{created['id']}").status_code == 404


def test_create_rejects_nonsense_limits(world):
    sl = world["setlist"]
    for body in ({"max_uses": 0}, {"expires_days": 0}, {"expires_days": 400}):
        assert world["ada"].post(f"/api/v1/setlists/{sl}/invites", json=body).status_code == 422


# preview --------------------------------------------------------------------------------


def test_preview_without_a_session_is_401(world, make_client):
    token = _token(_invite(world))
    anon = make_client()
    r = anon.get(f"/api/v1/invites/{token}")
    assert r.status_code == 401 and r.json() == {"error": "signed_out"}
    assert anon.post(f"/api/v1/invites/{token}/accept").status_code == 401


def test_preview_shows_name_owner_and_counts(world):
    token = _token(_invite(world))
    r = world["bea"].get(f"/api/v1/invites/{token}")
    assert r.status_code == 200
    body = r.json()
    assert body["setlist_name"] == "Gig"
    assert body["owner_name"] == "Ada Lovelace"
    assert body["songs"] == 2  # the removed entry is not counted
    assert body["members"] == 1
    assert body["already_member"] is False
    assert "token" not in body and "setlist_id" not in body


def test_preview_never_joins(world):
    token = _token(_invite(world))
    world["bea"].get(f"/api/v1/invites/{token}")
    assert world["bea_id"] not in _members(world)
    assert _changes(world, "member_joined") == []
    with Session(world["engine"]) as db:
        assert db.exec(select(models.SetlistInvite)).one().uses == 0


def test_accept_is_post_only(world):
    token = _token(_invite(world))
    assert world["bea"].get(f"/api/v1/invites/{token}/accept").status_code == 405
    assert world["bea"].get(f"/join/{token}").status_code == 200  # the page, not a join
    assert world["bea_id"] not in _members(world)


# accept ---------------------------------------------------------------------------------


def test_accept_adds_a_member_and_appends_member_joined(world):
    created = _invite(world)
    r = world["bea"].post(f"/api/v1/invites/{_token(created)}/accept")
    assert r.status_code == 200 and r.json() == {"setlist_id": world["setlist"]}
    assert world["bea_id"] in _members(world)
    with Session(world["engine"]) as db:
        member = db.get(models.SetlistMember, (world["setlist"], world["bea_id"]))
        setlist = db.get(models.Setlist, world["setlist"])
        invite = db.exec(select(models.SetlistInvite)).one()
    assert member.role == "member" and member.via_invite_id == created["id"]
    assert invite.uses == 1
    # Convention: one transaction writes the change, bumps the version, appends the row.
    assert setlist.version == 4
    (change,) = _changes(world, "member_joined")
    assert change.actor_id == world["bea_id"] and change.version == 4
    assert change.affected_members == 1  # the members other than the joiner
    assert json.loads(change.payload_json)["user_id"] == world["bea_id"]
    # A new member starts "caught up": the joiner is not told about history.
    assert member.last_seen_version == 4


def test_accepting_twice_is_idempotent(world):
    token = _token(_invite(world, max_uses=1))
    first = world["bea"].post(f"/api/v1/invites/{token}/accept")
    second = world["bea"].post(f"/api/v1/invites/{token}/accept")
    assert first.status_code == second.status_code == 200
    assert first.json() == second.json()
    assert len(_changes(world, "member_joined")) == 1
    with Session(world["engine"]) as db:
        assert db.exec(select(models.SetlistInvite)).one().uses == 1
        assert db.get(models.Setlist, world["setlist"]).version == 4


def test_the_owner_opening_their_own_link_is_a_no_op(world):
    token = _token(_invite(world))
    r = world["ada"].post(f"/api/v1/invites/{token}/accept")
    assert r.status_code == 200
    with Session(world["engine"]) as db:
        member = db.get(models.SetlistMember, (world["setlist"], world["ada_id"]))
    assert member.role == "owner"
    assert _changes(world, "member_joined") == []
    assert world["ada"].get(f"/api/v1/invites/{token}").json()["already_member"] is True


# dead tokens ----------------------------------------------------------------------------


def _dead_tokens(world):
    revoked = _invite(world)
    world["ada"].delete(f"/api/v1/setlists/{world['setlist']}/invites/{revoked['id']}")
    expired = _invite(world)
    maxed = _invite(world, max_uses=1)
    world["cy"].post(f"/api/v1/invites/{_token(maxed)}/accept")
    with Session(world["engine"]) as db:
        row = db.get(models.SetlistInvite, expired["id"])
        row.expires_at = _ago(seconds=5)
        db.add(row)
        db.commit()
    return {"revoked": _token(revoked), "expired": _token(expired), "maxed": _token(maxed),
            "garbage": "not-a-token"}


def test_dead_tokens_are_all_the_same_404(world):
    for label, token in _dead_tokens(world).items():
        bea = world["make_client"]()  # a fresh limiter: eight failures would trip it
        world["login"](bea, "bea@example.com")
        for r in (bea.get(f"/api/v1/invites/{token}"),
                  bea.post(f"/api/v1/invites/{token}/accept")):
            assert r.status_code == 404, label
            assert r.json() == {"error": "not_found"}, label
    assert world["bea_id"] not in _members(world)


def test_a_token_for_a_deleted_setlist_is_404(world):
    token = _token(_invite(world))
    with Session(world["engine"]) as db:
        sl = db.get(models.Setlist, world["setlist"])
        sl.deleted_at = _ago(seconds=1)
        db.add(sl)
        db.commit()
    assert world["bea"].get(f"/api/v1/invites/{token}").status_code == 404
    assert world["bea"].post(f"/api/v1/invites/{token}/accept").status_code == 404


def test_max_uses_counts_distinct_joins_and_stops_the_next(world):
    token = _token(_invite(world, max_uses=1))
    assert world["bea"].post(f"/api/v1/invites/{token}/accept").status_code == 200
    assert world["cy"].post(f"/api/v1/invites/{token}/accept").status_code == 404
    assert world["cy_id"] not in _members(world)


def test_revoking_leaves_existing_members(world):
    created = _invite(world)
    token = _token(created)
    assert world["bea"].post(f"/api/v1/invites/{token}/accept").status_code == 200
    r = world["ada"].delete(f"/api/v1/setlists/{world['setlist']}/invites/{created['id']}")
    assert r.status_code == 204
    assert world["bea_id"] in _members(world)
    assert world["cy"].post(f"/api/v1/invites/{token}/accept").status_code == 404
    # revoking again is harmless
    assert world["ada"].delete(
        f"/api/v1/setlists/{world['setlist']}/invites/{created['id']}").status_code == 204
    listed = world["ada"].get(f"/api/v1/setlists/{world['setlist']}/invites").json()
    assert listed[0]["revoked_at"] is not None


# rate limit -----------------------------------------------------------------------------


def test_failed_lookups_are_rate_limited(world):
    live = _token(_invite(world))
    codes = [world["bea"].get(f"/api/v1/invites/guess-{n}").status_code for n in range(8)]
    assert codes[:5] == [404] * 5
    assert codes[5:] == [429] * 3
    # blocked means blocked: even the right token waits, and nothing joined
    r = world["bea"].post(f"/api/v1/invites/{live}/accept")
    assert r.status_code == 429 and r.headers["retry-after"] == "600"
    assert world["bea_id"] not in _members(world)


def test_good_lookups_do_not_burn_the_budget(world):
    token = _token(_invite(world))
    for _ in range(12):
        assert world["bea"].get(f"/api/v1/invites/{token}").status_code == 200


# the page and return_to ----------------------------------------------------------------


def test_signed_out_join_page_goes_through_google_and_returns(world, make_client, google):
    token = _token(_invite(world))
    anon = make_client()
    anon.app.include_router(invites_module.page_router)
    r = anon.get(f"/join/{token}")
    assert r.status_code == 302
    assert r.headers["location"] == f"/signin.html?return_to=/join/{token}"
    # signin.html hands return_to to Google's start; the callback returns to /join/<t>
    cb = google.sign_in(anon, return_to=f"/join/{token}")
    assert cb.status_code == 302 and cb.headers["location"] == f"/join/{token}"
    page = anon.get(f"/join/{token}")
    assert page.status_code == 200 and "text/html" in page.headers["content-type"]
    assert page.headers["cache-control"] == "no-store"
    assert "member_joined" not in page.text


def test_join_page_does_not_leak_whether_a_token_exists(world, make_client):
    anon = make_client()
    anon.app.include_router(invites_module.page_router)
    assert anon.get("/join/whatever").headers["location"].startswith("/signin.html")
    # signed in, the static page is the same for a live and a dead token
    live = _token(_invite(world))
    a = world["bea"].get(f"/join/{live}")
    b = world["bea"].get("/join/dead-token")
    assert a.status_code == b.status_code == 200 and a.text == b.text


def test_join_html_posts_and_never_gets_to_join():
    from pathlib import Path

    page = (Path(__file__).resolve().parents[2] / "web" / "join.html").read_text("utf-8")
    assert "/accept" in page and "method: 'POST'" in page
