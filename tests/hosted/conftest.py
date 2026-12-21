"""Shared fixtures for the hosted-layer tests (docs/09 section 9 conventions): an
in-memory SQLite on a StaticPool, a fake Google (a local RSA key signs the ID
tokens, an httpx MockTransport plays the token endpoint, as discorso's tests do)
and a `login()` helper that inserts a session row directly."""

from __future__ import annotations

import base64
import hashlib
import shutil
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import event

from woodshed.hosted.app import create_app
from woodshed.hosted.auth.google import TOKEN_URL, GoogleOidc
from woodshed.hosted.db.session import make_engine, migrate
from woodshed.hosted.settings import Settings

CLIENT_ID = "practice-test.apps.googleusercontent.com"
PUBLIC_URL = "https://practice.test"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


class FakeGoogle:
    """Answers the token endpoint with an ID token; checks PKCE like Google does."""

    ID_TOKEN_MARK = "FAKE-ID-TOKEN-MARK"

    def __init__(self) -> None:
        self.email: str | None = "Ada@Example.com"
        self.name: str | None = "Ada Lovelace"
        self.sub = "google-sub-1"
        self.email_verified: bool = True
        self.nonce_override: str | None = None
        self.key: str = "good"  # "other" signs with a key the server does not trust
        self.audience = CLIENT_ID
        self.challenge: str | None = None
        self.nonce: str | None = None
        self.posts: list[dict[str, Any]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        assert str(request.url) == TOKEN_URL
        form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
        self.posts.append(form)
        verifier = form["code_verifier"].encode()
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier).digest()).rstrip(b"=")
        if challenge.decode() != self.challenge or form["code"] != "good-code":
            return httpx.Response(400, json={"error": "invalid_grant"})
        now = int(time.time())
        claims: dict[str, Any] = {
            "iss": "https://accounts.google.com",
            "aud": self.audience,
            "sub": self.sub,
            "email_verified": self.email_verified,
            "nonce": self.nonce_override or self.nonce,
            "iat": now,
            "exp": now + 3600,
            "marker": self.ID_TOKEN_MARK,
        }
        if self.email is not None:
            claims["email"] = self.email
        if self.name is not None:
            claims["name"] = self.name
        token = jwt.encode(claims, OTHER_KEY if self.key == "other" else KEY, algorithm="RS256")
        return httpx.Response(200, json={"id_token": token, "access_token": "ACCESS-TOKEN-MARK"})

    def start(self, client: TestClient, return_to: str | None = None) -> str:
        """Hit /auth/google/start, remember the PKCE challenge and nonce; return the state."""
        params = {"return_to": return_to} if return_to is not None else None
        response = client.get("/api/v1/auth/google/start", params=params)
        assert response.status_code == 302, response.text
        query = {k: v[0] for k, v in parse_qs(urlparse(response.headers["location"]).query).items()}
        self.challenge, self.nonce = query["code_challenge"], query["nonce"]
        return query["state"]

    def sign_in(
        self, client: TestClient, code: str = "good-code", return_to: str | None = None
    ) -> httpx.Response:
        state = self.start(client, return_to)
        return client.get("/api/v1/auth/google/callback", params={"code": code, "state": state})


@pytest.fixture
def public_url() -> str:
    return PUBLIC_URL


@pytest.fixture
def google() -> FakeGoogle:
    return FakeGoogle()


@pytest.fixture(scope="session")
def _migrated_template(tmp_path_factory) -> Path:
    """Run the migrations ONCE per session; every test copies the resulting file."""
    path = tmp_path_factory.mktemp("template") / "practice.db"
    eng = make_engine(path)
    migrate(eng)
    with eng.connect() as conn:  # fold the WAL into the main file so a plain copy is whole
        conn.exec_driver_sql("PRAGMA wal_checkpoint(TRUNCATE)")
    eng.dispose()
    return path


@pytest.fixture
def engine(tmp_path_factory, _migrated_template):
    """A file-backed database with real, separate connections -- as production has."""
    # (The old in-memory StaticPool shared ONE connection across the test thread and the
    # render/analysis/live worker threads, which raced intermittently under load. Running
    # alembic per test on a file then doubled the suite time, hence the template copy.)
    path = tmp_path_factory.mktemp("db") / "practice.db"
    shutil.copyfile(_migrated_template, path)
    eng = make_engine(path)

    @event.listens_for(eng, "connect")
    def _fast(dbapi_conn, _record):  # tests only: no fsync per commit
        dbapi_conn.execute("PRAGMA synchronous=OFF")

    yield eng
    eng.dispose()


@pytest.fixture
def make_client(tmp_path, engine, google) -> Callable[..., TestClient]:
    def _make(probe=None, **overrides: object) -> TestClient:
        values: dict[str, object] = {
            "data_dir": tmp_path,
            "google_client_id": CLIENT_ID,
            "google_client_secret": "not-a-real-secret",
            "public_url": PUBLIC_URL,
        }
        values.update(overrides)
        settings = Settings(_env_file=None, **values)
        oidc = GoogleOidc(
            settings,
            http=httpx.Client(transport=httpx.MockTransport(google.handler)),
            keys=lambda _token: KEY.public_key(),
        )
        app = create_app(settings, engine=engine, oidc=oidc, probe=probe)
        # The session cookie is Secure, so the test client speaks https.
        return TestClient(app, base_url="https://testserver", follow_redirects=False)

    return _make


@pytest.fixture
def client(make_client) -> TestClient:
    return make_client()


@pytest.fixture
def login(engine):
    """`login(client, email=..., kind="browser")`: insert a user (reused by email) and a
    session row directly, skipping Google. A browser session is set as the client's cookie;
    any other kind is returned as a bearer token only. Returns `(user_id, token)`."""
    from sqlmodel import Session, select

    from woodshed.hosted.auth.google import COOKIE_NAME, open_session
    from woodshed.hosted.db.models import User

    def _login(client: TestClient, email: str = "ada@example.com", kind: str = "browser"):
        with Session(engine) as db:
            user = db.exec(select(User).where(User.email == email)).first()
            if user is None:
                user = User(google_sub=f"sub-{email}", email=email, display_name=email)
                db.add(user)
                db.flush()
            token = open_session(db, user.id, kind=kind, days=30 if kind == "browser" else 365)
            db.commit()
            uid = user.id
        if kind == "browser":
            client.cookies.set(COOKIE_NAME, token)
        return uid, token

    return _login
