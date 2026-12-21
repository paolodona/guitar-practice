"""Pairing endpoints (docs/09 section 6.2).

    POST /me/pairing-codes  {kind: cli|agent}          -> {code:"ABCD-EFGH", expires_at}
    POST /auth/pair         {code, label?, kind}       -> {token}   (token shown once)

The first is a signed-in browser call (cookie, same-origin). The second is made by the
device, which has no cookie: wrong guesses go through `PairLimiter` (5 per client and 20
overall per 10 minutes) and a blocked client is refused even with the right code."""

from __future__ import annotations

import time
from typing import Literal

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from ..auth import pairing
from ..auth.deps import CurrentUser, Db, require_same_origin
from ..auth.limiter import PairLimiter
from ..errors import ApiError
from .invites import _client  # same client-address rule as invite lookups

router = APIRouter(tags=["pairing"])

Kind = Literal["cli", "agent"]


class CodeBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Kind


class PairBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str = Field(min_length=1, max_length=64)
    kind: Kind
    label: str | None = Field(default=None, max_length=80)


def _limiter(request: Request) -> PairLimiter:
    state = request.app.state
    if getattr(state, "pair_limiter", None) is None:
        state.pair_limiter = PairLimiter()
    return state.pair_limiter


@router.post("/me/pairing-codes", dependencies=[Depends(require_same_origin)])
def make_pairing_code(body: CodeBody, db: Db, user: CurrentUser) -> dict:
    code, row = pairing.make_code(db, user.id, body.kind)
    return {"code": code, "expires_at": row.expires_at}


@router.post("/auth/pair", dependencies=[Depends(require_same_origin)])
def pair(body: PairBody, request: Request, db: Db):
    limiter, client, now = _limiter(request), _client(request), time.monotonic()
    if limiter.blocked(client, now):
        return JSONResponse(
            {"error": "too_many_tries"},
            status_code=429,
            headers={"Retry-After": "600", "Cache-Control": "no-store"},
        )
    token = pairing.redeem(db, body.code, body.kind, body.label)
    if token is None:
        limiter.fail(client, now)
        raise ApiError(401, "bad_code")
    return {"token": token}
