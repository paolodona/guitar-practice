"""Request guards (docs/09 sections 4.2 and 9, task 1.5).

* `current_user`: the signed-in browser user, from the `practice_session` cookie.
  401 `{"error":"signed_out"}` otherwise. Only a `browser` session counts as a
  cookie -- agent and CLI tokens are never cookies.
* `require_same_origin`: CSRF. A non-GET request whose `Origin` header is present
  must be `PUBLIC_URL`'s origin (403), and a request with a body must be
  `application/json` or `multipart/form-data` (415). With SameSite=Lax that is
  enough here; there are no tokens.
* `bearer_session(*kinds)`: an `Authorization: Bearer` session restricted by kind.
  A bearer session may call only the agent WS and the import endpoints, so no
  cookie route uses this and `current_user` never accepts a bearer token.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import Depends, Request
from sqlmodel import Session

from ..db.models import AuthSession, User
from ..errors import ApiError
from .google import COOKIE_NAME, SIGNED_OUT, find_session

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
BODY_TYPES = {"application/json", "multipart/form-data"}


def get_db(request: Request) -> Iterator[Session]:
    with Session(request.app.state.engine) as session:
        yield session


Db = Annotated[Session, Depends(get_db)]


@dataclass
class Authed:
    user: User
    session: AuthSession


def _live_user(db: Session, row: AuthSession | None) -> Authed | None:
    user = db.get(User, row.user_id) if row else None
    if row is None or user is None or user.disabled_at is not None:
        return None
    return Authed(user, row)


def optional_session(request: Request, db: Session) -> Authed | None:
    """The signed-in browser session, or None. Only a `browser` session is a cookie."""
    row = find_session(db, request.cookies.get(COOKIE_NAME))
    if row is not None and row.kind != "browser":
        row = None
    return _live_user(db, row)


def current_session(request: Request, db: Db) -> Authed:
    auth = optional_session(request, db)
    if auth is None:
        raise ApiError(401, SIGNED_OUT)
    return auth


def current_user(auth: Annotated[Authed, Depends(current_session)]) -> User:
    return auth.user


CurrentUser = Annotated[User, Depends(current_user)]


def _origin(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}".lower()


def require_same_origin(request: Request) -> None:
    if request.method in SAFE_METHODS:
        return
    origin = request.headers.get("origin")
    if origin is not None:
        settings = request.app.state.settings
        expected = _origin(settings.public_url or str(request.base_url))
        if origin.strip().rstrip("/").lower() != expected:
            raise ApiError(403, "bad_origin")
    has_body = request.headers.get("content-length", "0") not in ("", "0") or (
        "transfer-encoding" in request.headers
    )
    if has_body:
        kind = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if kind not in BODY_TYPES:
            raise ApiError(415, "unsupported_media_type")


def bearer_session(*kinds: str) -> Callable[..., Authed]:
    """A dependency accepting only a bearer token whose session kind is in `kinds`."""

    def dep(request: Request, db: Db) -> Authed:
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        row = find_session(db, token.strip()) if scheme.lower() == "bearer" else None
        if row is not None and row.kind not in kinds:
            row = None
        auth = _live_user(db, row)
        if auth is None:
            raise ApiError(401, SIGNED_OUT)
        return auth

    return dep
