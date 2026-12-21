"""Sign in with Google: OpenID Connect authorization-code flow with PKCE, state and nonce.

Lifted from discorso (github paolodona/discorso, engine/src/zibzib/auth/google.py, commit
dc2724e) and adapted per docs/09 section 4.2: the family, invite and allowlist logic is
gone -- sign-up is open to any Google account whose email is verified (D5) -- the user
model is `users`, the scope adds `profile` for `display_name`, and a validated
`return_to` rides through `oauth_states`.

The state, the PKCE verifier and the nonce live ten minutes in `oauth_states` (state
stored only as a sha256). Google's ID token is checked against its JWKS (signature,
issuer, audience, expiry, nonce) and its email must be verified. The app then sets its
own opaque session cookie (`practice_session`; only a sha256 is stored). No Google token
ever reaches the client, and no app secret is needed to sign anything.
"""

from __future__ import annotations

import base64
import hashlib
import re
import secrets
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode

import httpx
import jwt
from fastapi import HTTPException
from sqlmodel import Session, col, delete, select

from ..db.models import AuthSession, OauthState, User
from ..settings import Settings

COOKIE_NAME = "practice_session"
SIGNED_OUT = "signed_out"
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs"
ISSUERS = ("https://accounts.google.com", "accounts.google.com")
STATE_MINUTES = 10
BROWSER_DAYS = 30
# Sliding expiry is pushed forward at most this often, not on every request.
SLIDE_EVERY = timedelta(hours=1)
# A paired agent or CLI stays signed in this long after its last use (docs/09 section 6.2).
DEVICE_DAYS = 365
# Browsers cap cookie lifetimes at 400 days; the server-side expiry is the one that slides.
COOKIE_MAX_AGE = 400 * 24 * 3600

_RETURN_TO = re.compile(r"/(?!/)[\w\-/]*")

# The key that signed an ID token (PyJWKClient in production; a local key in tests).
KeyResolver = Callable[[str], Any]


def utcnow() -> datetime:
    return datetime.now(UTC)


def iso(dt: datetime) -> str:
    """The on-disk timestamp form: ISO-8601 UTC text, second precision."""
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(text: str) -> datetime:
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)


def hash_token(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def safe_return_to(value: str | None) -> str:
    """`return_to` is the only redirect parameter in the app: a local absolute path of
    word characters, dashes and slashes (in practice `/join/<token>`), else `/`."""
    if value and _RETURN_TO.fullmatch(value):
        return value
    return "/"


class SignInError(Exception):
    """The sign-in could not be completed. `reason` is for the log; the page stays generic."""

    def __init__(self, reason: str, *, not_allowed: bool = False) -> None:
        super().__init__(reason)
        self.not_allowed = not_allowed


@dataclass
class GoogleUser:
    subject: str
    email: str
    name: str | None = None
    return_to: str = "/"


def _pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode()).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


def _jwks_resolver() -> KeyResolver:
    client = jwt.PyJWKClient(JWKS_URL, cache_keys=True, timeout=10)
    return lambda token: client.get_signing_key_from_jwt(token).key


class GoogleOidc:
    """The two halves of the redirect flow. `http` and `keys` are injectable for tests."""

    def __init__(
        self,
        settings: Settings,
        *,
        http: httpx.Client | None = None,
        keys: KeyResolver | None = None,
    ) -> None:
        self.settings = settings
        self.http = http or httpx.Client(timeout=15)
        self.keys = keys or _jwks_resolver()

    @property
    def client_id(self) -> str:
        if not self.settings.google_client_id:
            raise HTTPException(status_code=503, detail="Google sign-in is not configured")
        return self.settings.google_client_id

    def start(
        self,
        db: Session,
        redirect_uri: str,
        return_to: str | None = None,
        now: datetime | None = None,
    ) -> str:
        """Store a fresh state/verifier/nonce and return Google's authorization URL."""
        now = now or utcnow()
        db.exec(delete(OauthState).where(col(OauthState.expires_at) < iso(now)))  # type: ignore[call-overload]
        state, verifier, nonce = (secrets.token_urlsafe(32) for _ in range(3))
        db.add(
            OauthState(
                state_hash=hash_token(state),
                code_verifier=verifier,
                nonce=nonce,
                return_to=safe_return_to(return_to),
                created_at=iso(now),
                expires_at=iso(now + timedelta(minutes=STATE_MINUTES)),
            )
        )
        db.commit()
        query = {
            "client_id": self.client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": "openid email profile",
            "state": state,
            "nonce": nonce,
            "code_challenge": _pkce_challenge(verifier),
            "code_challenge_method": "S256",
            "prompt": "select_account",
        }
        return f"{AUTH_URL}?{urlencode(query)}"

    def finish(
        self, db: Session, code: str, state: str, redirect_uri: str, now: datetime | None = None
    ) -> GoogleUser:
        """Check the state, exchange the code, verify the ID token. Open sign-up: any
        verified email may enter."""
        now = now or utcnow()
        row = db.get(OauthState, hash_token(state)) if state else None
        if row is None:
            raise SignInError("unknown or reused state")
        return_to = safe_return_to(row.return_to)
        db.delete(row)  # one use only
        db.commit()
        if row.expires_at <= iso(now):
            raise SignInError("state expired")
        try:
            response = self.http.post(
                TOKEN_URL,
                data={
                    "code": code,
                    "client_id": self.client_id,
                    "client_secret": self.settings.google_client_secret,
                    "redirect_uri": redirect_uri,
                    "grant_type": "authorization_code",
                    "code_verifier": row.code_verifier,
                },
            )
        except httpx.HTTPError as exc:
            raise SignInError(f"token endpoint unreachable: {exc}") from exc
        if response.status_code != 200:
            raise SignInError(f"token exchange failed ({response.status_code})")
        id_token = response.json().get("id_token")
        if not isinstance(id_token, str):
            raise SignInError("no id_token in the token response")
        try:
            claims = jwt.decode(
                id_token,
                self.keys(id_token),
                algorithms=["RS256"],
                audience=self.client_id,
                issuer=ISSUERS,
                options={"require": ["exp", "iat", "iss", "aud", "sub"]},
                leeway=60,
            )
        except jwt.PyJWTError as exc:
            raise SignInError(f"invalid id_token: {exc}") from exc
        if claims.get("nonce") != row.nonce:
            raise SignInError("nonce mismatch")
        email = str(claims.get("email") or "").strip().lower()
        if not email or claims.get("email_verified") is not True:
            raise SignInError("email missing or not verified", not_allowed=True)
        name = claims.get("name")
        return GoogleUser(
            subject=str(claims["sub"]),
            email=email,
            name=name.strip() or None if isinstance(name, str) else None,
            return_to=return_to,
        )


def open_session(
    db: Session,
    user_id: str,
    *,
    kind: str = "browser",
    days: int = BROWSER_DAYS,
    label: str | None = None,
    now: datetime | None = None,
) -> str:
    """Store a session and return the opaque token (a cookie for `browser`, a bearer
    token for `agent`/`cli`). Only its sha256 is kept."""
    now = now or utcnow()
    token = secrets.token_urlsafe(32)
    db.add(
        AuthSession(
            user_id=user_id,
            kind=kind,
            label=label,
            token_hash=hash_token(token),
            created_at=iso(now),
            last_seen_at=iso(now),
            expires_at=iso(now + timedelta(days=days)),
        )
    )
    return token


def sign_in(db: Session, user: GoogleUser, now: datetime | None = None) -> str:
    """Find or create the user for this Google `sub` (open sign-up), open a browser
    session; returns the cookie token. A disabled account is refused."""
    now = now or utcnow()
    row = db.exec(select(User).where(User.google_sub == user.subject)).first()
    if row is None:
        row = User(google_sub=user.subject, email=user.email, created_at=iso(now))
    if row.disabled_at is not None:
        raise SignInError(f"{user.email}: account disabled", not_allowed=True)
    row.email = user.email
    if user.name:
        row.display_name = user.name
    row.last_login_at = iso(now)
    db.add(row)
    db.flush()
    token = open_session(db, row.id, now=now)
    db.commit()
    return token


def find_session(
    db: Session, token: str | None, now: datetime | None = None, *, slide: bool = True
) -> AuthSession | None:
    """The live session for `token`, its expiry slid forward (at most hourly); None when
    signed out, revoked or expired. An expired row is deleted."""
    if not token:
        return None
    now = now or utcnow()
    row = db.exec(select(AuthSession).where(AuthSession.token_hash == hash_token(token))).first()
    if row is None or row.revoked_at is not None:
        return None
    if row.expires_at <= iso(now):
        db.delete(row)
        db.commit()
        return None
    last = parse_iso(row.last_seen_at or row.created_at)
    if slide and now - last >= SLIDE_EVERY:
        days = BROWSER_DAYS if row.kind == "browser" else DEVICE_DAYS
        row.last_seen_at = iso(now)
        row.expires_at = iso(now + timedelta(days=days))
        db.add(row)
        db.commit()
        db.refresh(row)
    return row


def sign_out(db: Session, token: str | None) -> None:
    if not token:
        return
    db.exec(delete(AuthSession).where(col(AuthSession.token_hash) == hash_token(token)))  # type: ignore[call-overload]
    db.commit()
