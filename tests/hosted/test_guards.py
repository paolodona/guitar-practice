"""docs/09 task 1.5: current_user, require_same_origin, bearer sessions by kind."""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends
from sqlmodel import Session, select

from woodshed.hosted.auth.deps import (
    Authed,
    CurrentUser,
    bearer_session,
    require_same_origin,
)
from woodshed.hosted.auth.google import COOKIE_NAME, iso, utcnow
from woodshed.hosted.db.models import AuthSession, User

OK = {"ok": True}


def _probe_app(client):
    """Mount throwaway routes that use the guards, the way real routers will."""
    app = client.app

    @app.get("/api/v1/_t/who")
    def who(user: CurrentUser):
        return {"email": user.email}

    @app.post("/api/v1/_t/write", dependencies=[Depends(require_same_origin)])
    def write(user: CurrentUser):
        return OK

    @app.post("/api/v1/_t/agent")
    def agent(auth: Annotated[Authed, Depends(bearer_session("agent"))]):
        return {"kind": auth.session.kind, "email": auth.user.email}

    @app.post("/api/v1/_t/import")
    def imp(auth: Annotated[Authed, Depends(bearer_session("cli", "agent"))]):
        return {"kind": auth.session.kind}

    return client


def test_signed_out_is_401_json(client) -> None:
    _probe_app(client)
    res = client.get("/api/v1/_t/who")
    assert res.status_code == 401
    assert res.json() == {"error": "signed_out"}
    assert res.headers["cache-control"] == "no-store"


def test_cookie_session_passes(client, login) -> None:
    _probe_app(client)
    login(client, "ada@example.com")
    assert client.get("/api/v1/_t/who").json() == {"email": "ada@example.com"}


def test_revoked_session_is_401(client, engine, login) -> None:
    _probe_app(client)
    login(client)
    with Session(engine) as db:
        row = db.exec(select(AuthSession)).one()
        row.revoked_at = iso(utcnow())
        db.add(row)
        db.commit()
    assert client.get("/api/v1/_t/who").status_code == 401


def test_expired_session_is_401(client, engine, login) -> None:
    _probe_app(client)
    login(client)
    with Session(engine) as db:
        row = db.exec(select(AuthSession)).one()
        row.expires_at = "2000-01-01T00:00:00Z"
        db.add(row)
        db.commit()
    assert client.get("/api/v1/_t/who").status_code == 401


def test_disabled_user_is_401(client, engine, login) -> None:
    _probe_app(client)
    login(client)
    with Session(engine) as db:
        u = db.exec(select(User)).one()
        u.disabled_at = iso(utcnow())
        db.add(u)
        db.commit()
    assert client.get("/api/v1/_t/who").status_code == 401


def test_an_agent_token_in_the_cookie_is_not_a_browser_session(client, login) -> None:
    _probe_app(client)
    _, token = login(client, kind="agent")
    client.cookies.set(COOKIE_NAME, token)
    assert client.get("/api/v1/_t/who").status_code == 401


def test_post_with_a_foreign_origin_is_403(client, login) -> None:
    _probe_app(client)
    login(client)
    res = client.post("/api/v1/_t/write", json={}, headers={"Origin": "https://evil.example"})
    assert res.status_code == 403
    assert res.json() == {"error": "bad_origin"}


def test_post_with_a_look_alike_origin_is_403(client, login, public_url) -> None:
    _probe_app(client)
    login(client)
    for origin in (public_url + ".evil.example", public_url + ":8443", "null"):
        res = client.post("/api/v1/_t/write", json={}, headers={"Origin": origin})
        assert res.status_code == 403, origin


def test_post_with_the_public_origin_passes(client, login, public_url) -> None:
    _probe_app(client)
    login(client)
    res = client.post("/api/v1/_t/write", json={}, headers={"Origin": public_url})
    assert res.status_code == 200 and res.json() == OK


def test_post_with_no_origin_and_the_cookie_passes(client, login) -> None:
    _probe_app(client)
    login(client)
    assert client.post("/api/v1/_t/write", json={}).status_code == 200


def test_bodyless_post_passes(client, login) -> None:
    _probe_app(client)
    login(client)
    assert client.post("/api/v1/_t/write").status_code == 200


def test_text_plain_post_is_415(client, login) -> None:
    _probe_app(client)
    login(client)
    res = client.post("/api/v1/_t/write", content="hello", headers={"Content-Type": "text/plain"})
    assert res.status_code == 415
    assert res.json() == {"error": "unsupported_media_type"}


def test_form_urlencoded_post_is_415(client, login) -> None:
    """The classic cross-site form encoding is not accepted either."""
    _probe_app(client)
    login(client)
    assert client.post("/api/v1/_t/write", data={"a": "b"}).status_code == 415


def test_multipart_post_passes(client, login) -> None:
    _probe_app(client)
    login(client)
    res = client.post("/api/v1/_t/write", files={"file": ("a.bin", b"xx")})
    assert res.status_code == 200


def test_origin_is_checked_before_content_type(client, login) -> None:
    _probe_app(client)
    login(client)
    res = client.post(
        "/api/v1/_t/write", content="x",
        headers={"Origin": "https://evil.example", "Content-Type": "text/plain"})
    assert res.status_code == 403


def test_the_origin_guard_does_not_apply_to_get(client, login) -> None:
    _probe_app(client)
    login(client)
    res = client.get("/api/v1/_t/who", headers={"Origin": "https://evil.example"})
    assert res.status_code == 200


def test_logout_is_origin_guarded(client, engine, login) -> None:
    login(client)
    res = client.post("/api/v1/auth/logout", headers={"Origin": "https://evil.example"})
    assert res.status_code == 403
    with Session(engine) as db:
        assert len(db.exec(select(AuthSession)).all()) == 1


def test_bearer_agent_token_passes_its_own_kind(client, login) -> None:
    _probe_app(client)
    _, token = login(client, kind="agent")
    client.cookies.clear()
    res = client.post("/api/v1/_t/agent", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 200 and res.json()["kind"] == "agent"


def test_bearer_of_the_wrong_kind_is_401(client, login) -> None:
    _probe_app(client)
    _, token = login(client, kind="cli")
    res = client.post("/api/v1/_t/agent", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 401
    assert client.post(
        "/api/v1/_t/import", headers={"Authorization": f"Bearer {token}"}).status_code == 200


def test_bearer_routes_refuse_a_browser_cookie_and_junk(client, login) -> None:
    _probe_app(client)
    login(client)  # a browser cookie is not a bearer token
    assert client.post("/api/v1/_t/agent").status_code == 401
    for header in ("Bearer nope", "Basic abc", "Bearer ", "garbage"):
        assert client.post("/api/v1/_t/agent", headers={"Authorization": header}).status_code == 401


def test_a_bearer_token_cannot_reach_cookie_routes(client, login) -> None:
    """A bearer session may call only the agent WS and the import endpoints (docs/09 4.2)."""
    _probe_app(client)
    _, token = login(client, kind="agent")
    client.cookies.clear()
    res = client.get("/api/v1/_t/who", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 401


def test_revoked_bearer_is_401(client, engine, login) -> None:
    _probe_app(client)
    _, token = login(client, kind="agent")
    with Session(engine) as db:
        row = db.exec(select(AuthSession)).one()
        row.revoked_at = iso(utcnow())
        db.add(row)
        db.commit()
    res = client.post("/api/v1/_t/agent", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 401
