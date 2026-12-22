"""docs/09 task 1.4: Google sign-in against a fake JWKS (ported from discorso's
tests; family/invite/allowlist cases dropped, sign-up is open, `return_to` added)."""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from http.cookies import SimpleCookie
from urllib.parse import parse_qs, urlparse

import pytest
from sqlmodel import Session, select

from woodshed.hosted.auth.google import (
    AUTH_URL,
    COOKIE_NAME,
    SLIDE_EVERY,
    GoogleOidc,
    find_session,
    hash_token,
    iso,
    safe_return_to,
)
from woodshed.hosted.db.models import AuthSession, OauthState, User

START = "/api/v1/auth/google/start"
CALLBACK = "/api/v1/auth/google/callback"


def _rows(engine, model):
    with Session(engine) as db:
        return db.exec(select(model)).all()


def test_start_redirects_to_google_and_stores_a_hashed_state(client, engine, public_url) -> None:
    res = client.get(START)
    assert res.status_code == 302
    loc = urlparse(res.headers["location"])
    assert f"{loc.scheme}://{loc.netloc}{loc.path}" == AUTH_URL
    q = {k: v[0] for k, v in parse_qs(loc.query).items()}
    assert q["redirect_uri"] == f"{public_url}/api/v1/auth/google/callback"
    assert q["scope"] == "openid email profile"
    assert q["code_challenge_method"] == "S256" and q["response_type"] == "code"
    (row,) = _rows(engine, OauthState)
    assert row.state_hash == hash_token(q["state"]) != q["state"]
    assert row.nonce == q["nonce"]
    assert row.expires_at == iso(datetime.fromisoformat(row.created_at) + timedelta(minutes=10))


def test_start_without_client_id_is_503(make_client) -> None:
    assert make_client(google_client_id="").get(START).status_code == 503


def test_callback_creates_a_user_and_a_second_one_reuses_it(client, engine, google) -> None:
    res = google.sign_in(client)
    assert res.status_code == 302 and res.headers["location"] == "/"
    (user,) = _rows(engine, User)
    assert (user.google_sub, user.email, user.display_name) == (
        "google-sub-1", "ada@example.com", "Ada Lovelace")
    assert user.last_login_at is not None
    first_id = user.id

    google.name = "Ada L."
    assert google.sign_in(client).status_code == 302
    (user,) = _rows(engine, User)
    assert user.id == first_id and user.display_name == "Ada L."
    assert len(_rows(engine, AuthSession)) == 2


def test_open_signup_any_verified_account(client, engine, google) -> None:
    for sub, mail in (("s1", "a@one.example"), ("s2", "b@two.example")):
        google.sub, google.email = sub, mail
        assert google.sign_in(client).status_code == 302
    assert len(_rows(engine, User)) == 2


@pytest.mark.parametrize(
    ("change", "status"),
    [
        ({"email_verified": False}, 403),
        ({"email": None}, 403),
        ({"nonce_override": "another-nonce"}, 400),
        ({"key": "other"}, 400),
        ({"audience": "someone-else"}, 400),
    ],
)
def test_refused_sign_ins_create_nothing(client, engine, google, change, status) -> None:
    for name, value in change.items():
        setattr(google, name, value)
    res = google.sign_in(client)
    assert res.status_code == status
    assert "text/html" in res.headers["content-type"]
    assert COOKIE_NAME not in res.headers.get("set-cookie", "")
    assert _rows(engine, User) == [] and _rows(engine, AuthSession) == []


def test_a_disabled_user_is_refused(client, engine, google) -> None:
    google.sign_in(client)
    with Session(engine) as db:
        u = db.exec(select(User)).one()
        u.disabled_at = "2026-01-01T00:00:00Z"
        db.add(u)
        db.commit()
    assert google.sign_in(client).status_code == 403


def test_state_is_single_use_and_unknown_state_is_refused(client, google) -> None:
    state = google.start(client)
    bad = client.get(CALLBACK, params={"code": "good-code", "state": "nope"})
    assert bad.status_code == 400
    ok = client.get(CALLBACK, params={"code": "good-code", "state": state})
    assert ok.status_code == 302
    again = client.get(CALLBACK, params={"code": "good-code", "state": state})
    assert again.status_code == 400


def test_state_expires_after_ten_minutes(client, engine, google, public_url) -> None:
    oidc: GoogleOidc = client.app.state.oidc
    now = datetime.now(UTC)
    with Session(engine) as db:
        url = oidc.start(db, f"{public_url}/cb", now=now - timedelta(minutes=10, seconds=1))
    q = {k: v[0] for k, v in parse_qs(urlparse(url).query).items()}
    google.challenge, google.nonce = q["code_challenge"], q["nonce"]
    stale = client.get(CALLBACK, params={"code": "good-code", "state": q["state"]})
    assert stale.status_code == 400
    assert _rows(engine, User) == []


def test_start_prunes_expired_states(client, engine) -> None:
    oidc: GoogleOidc = client.app.state.oidc
    with Session(engine) as db:
        oidc.start(db, "x", now=datetime.now(UTC) - timedelta(hours=1))
    client.get(START)
    assert len(_rows(engine, OauthState)) == 1


def test_cancelled_at_google_is_a_400_page(client) -> None:
    res = client.get(CALLBACK, params={"error": "access_denied"})
    assert res.status_code == 400 and "text/html" in res.headers["content-type"]
    assert START in res.text


def test_cookie_flags_are_exact(client, google) -> None:
    res = google.sign_in(client)
    jar: SimpleCookie = SimpleCookie()
    jar.load(res.headers["set-cookie"])
    morsel = jar[COOKIE_NAME]
    assert morsel["httponly"] is True
    assert morsel["secure"] is True
    assert morsel["samesite"].lower() == "lax"
    assert morsel["path"] == "/"
    assert int(morsel["max-age"]) == 400 * 24 * 3600
    assert COOKIE_NAME == "practice_session"


def test_only_a_hash_of_the_session_token_is_stored(client, engine, google) -> None:
    google.sign_in(client)
    (row,) = _rows(engine, AuthSession)
    token = client.cookies[COOKIE_NAME]
    assert row.token_hash == hash_token(token) != token
    assert row.kind == "browser"
    created = datetime.fromisoformat(row.created_at)
    assert datetime.fromisoformat(row.expires_at) - created == timedelta(days=30)


def test_no_google_token_reaches_the_client(client, google) -> None:
    res = google.sign_in(client)
    blob = res.text + str(dict(res.headers)) + str(dict(client.cookies))
    assert google.ID_TOKEN_MARK not in blob and "ACCESS-TOKEN-MARK" not in blob
    # No JWT anywhere. A JWT's header and payload are both base64 JSON, so it always reads
    # "eyJ...eyJ"; a bare "eyJ" also turns up by chance in the random session cookie (about
    # 1 run in 6000; it failed that way on 2026-12-22), and that cookie has no dot in it.
    assert not re.search(r"eyJ[\w-]*\.eyJ", blob)


def test_session_slides_at_most_once_an_hour(client, engine, google) -> None:
    google.sign_in(client)
    token = client.cookies[COOKIE_NAME]
    with Session(engine) as db:
        row = db.exec(select(AuthSession)).one()
        base = datetime.fromisoformat(row.last_seen_at)
        before = row.expires_at
        assert find_session(db, token, now=base + SLIDE_EVERY - timedelta(minutes=1))
        assert db.exec(select(AuthSession)).one().expires_at == before  # too soon
        later = base + SLIDE_EVERY + timedelta(minutes=1)
        assert find_session(db, token, now=later)
        row = db.exec(select(AuthSession)).one()
        assert row.expires_at == iso(later + timedelta(days=30))
        assert row.last_seen_at == iso(later)


def test_expired_session_is_deleted(client, engine, google) -> None:
    google.sign_in(client)
    token = client.cookies[COOKIE_NAME]
    with Session(engine) as db:
        row = db.exec(select(AuthSession)).one()
        gone = datetime.fromisoformat(row.expires_at) + timedelta(seconds=1)
        assert find_session(db, token, now=gone) is None
        assert db.exec(select(AuthSession)).all() == []


def test_revoked_and_unknown_tokens_find_nothing(client, engine, google) -> None:
    google.sign_in(client)
    token = client.cookies[COOKIE_NAME]
    with Session(engine) as db:
        assert find_session(db, None) is None
        assert find_session(db, "junk") is None
        row = db.exec(select(AuthSession)).one()
        row.revoked_at = iso(datetime.now(UTC))
        db.add(row)
        db.commit()
        assert find_session(db, token) is None


@pytest.mark.parametrize("value", ["/", "/join/abc", "/join/abc-DEF_9/x"])
def test_return_to_accepts_local_paths(value) -> None:
    assert safe_return_to(value) == value


@pytest.mark.parametrize(
    "value", ["//evil.com", "https://x", "/\\x", "join/abc", "/join/abc\n", "/a?b=c", "", None]
)
def test_return_to_rejects_everything_else(value) -> None:
    assert safe_return_to(value) == "/"


def test_return_to_round_trips_through_google(client, engine, google) -> None:
    res = google.sign_in(client, return_to="/join/abc")
    assert res.headers["location"] == "/join/abc"
    google.sign_in(client)  # a start with no return_to lands on /
    res = google.sign_in(client, return_to="//evil.com")
    assert res.headers["location"] == "/"


def test_logout_deletes_the_row_and_kills_the_cookie(client, engine, google) -> None:
    google.sign_in(client)
    token = client.cookies[COOKIE_NAME]
    res = client.post("/api/v1/auth/logout")
    assert res.status_code == 204
    assert _rows(engine, AuthSession) == []
    assert COOKIE_NAME in res.headers["set-cookie"]
    with Session(engine) as db:
        assert find_session(db, token) is None


def test_logout_without_a_session_is_still_204(client) -> None:
    assert client.post("/api/v1/auth/logout").status_code == 204


