"""Sign-in: start and finish Google's redirect flow, sign out. Lifted from discorso
(engine/src/zibzib/api/routers/auth.py, commit dc2724e), minus the family, pairing and
local-mode routes. Public routes: they work without a session."""

from __future__ import annotations

import html
import logging

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse

from ..auth.deps import Db, require_same_origin
from ..auth.google import (
    COOKIE_MAX_AGE,
    COOKIE_NAME,
    SignInError,
    safe_return_to,
    sign_in,
    sign_out,
)
from ..settings import Settings

log = logging.getLogger(__name__)

router = APIRouter(prefix="/auth", tags=["auth"])

CALLBACK_PATH = "/api/v1/auth/google/callback"
START_PATH = "/api/v1/auth/google/start"


def _redirect_uri(request: Request) -> str:
    settings: Settings = request.app.state.settings
    base = settings.public_url or str(request.base_url)
    return base.rstrip("/") + CALLBACK_PATH


def _result_page(message: str, status: int) -> HTMLResponse:
    body = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>practice</title></head>
<body style="font: 18px/1.4 system-ui, sans-serif; max-width: 28rem;
  margin: 4rem auto; padding: 0 1rem">
<p>{html.escape(message)}</p>
<p><a href="{START_PATH}">Try again</a></p>
</body></html>"""
    return HTMLResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


def set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        COOKIE_NAME,
        token,
        max_age=COOKIE_MAX_AGE,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
    )


@router.get("/google/start", response_class=RedirectResponse, status_code=302)
def google_start(request: Request, db: Db, return_to: str | None = None) -> RedirectResponse:
    url = request.app.state.oidc.start(
        db, _redirect_uri(request), return_to=safe_return_to(return_to)
    )
    return RedirectResponse(url, status_code=302)


@router.get("/google/callback", response_class=RedirectResponse, status_code=302)
def google_callback(
    request: Request,
    db: Db,
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
) -> Response:
    if error or not code or not state:
        log.info("sign-in cancelled or malformed callback (error=%s)", error)
        return _result_page("Sign-in was cancelled or did not complete.", 400)
    try:
        user = request.app.state.oidc.finish(db, code, state, _redirect_uri(request))
        token = sign_in(db, user)
    except SignInError as exc:
        log.warning("sign-in refused: %s", exc)
        if exc.not_allowed:
            return _result_page("This Google account cannot sign in.", 403)
        return _result_page("Sign-in did not complete.", 400)
    log.info("signed in: %s", user.email)
    response = RedirectResponse(safe_return_to(user.return_to), status_code=302)
    set_session_cookie(response, token)
    return response


@router.post("/logout", status_code=204, dependencies=[Depends(require_same_origin)])
def logout(request: Request, db: Db) -> Response:
    sign_out(db, request.cookies.get(COOKIE_NAME))
    response = Response(status_code=204)
    response.delete_cookie(COOKIE_NAME, path="/", secure=True, httponly=True, samesite="lax")
    return response
