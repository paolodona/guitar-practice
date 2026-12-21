"""`GET /auth/me`: who am I. Public: signed out is a 200 `{"signed_in": false}`, so the
front end can ask without being redirected. Never returns `google_sub`."""

from __future__ import annotations

from fastapi import APIRouter, Request
from sqlmodel import select

from ..auth.deps import CurrentUser, Db, optional_session
from ..db.models import AgentDevice, AuthSession
from ..storage import cache

router = APIRouter(tags=["me"])

# Capture and the old library scan are hidden in v1 (docs/09 sections 6.6 and 9): the client
# hides, not disables, what is false. "devices" is the one that varies per user, see below.
CAPABILITIES = {"devices": False, "capture": False, "library_scan": False,
                "spotify_import": False}


def _has_paired_device(db, user_id: str) -> bool:
    """A live (un-revoked) agent session of this user that has reported at least one device.
    Whether it is online right now comes over the live socket; Web MIDI is the browser's own."""
    return db.exec(
        select(AgentDevice.id)
        .join(AuthSession, AuthSession.id == AgentDevice.session_id)
        .where(AuthSession.user_id == user_id, AuthSession.kind == "agent",
               AuthSession.revoked_at.is_(None))
        .limit(1)
    ).first() is not None


@router.get("/auth/me")
def get_me(request: Request, db: Db) -> dict:
    auth = optional_session(request, db)
    if auth is None:
        return {"signed_in": False}
    user = auth.user
    return {
        "signed_in": True,
        "user": {"id": user.id, "email": user.email, "display_name": user.display_name},
        "capabilities": {**CAPABILITIES, "devices": _has_paired_device(db, user.id)},
    }


@router.get("/me/storage")
def get_storage(request: Request, db: Db, user: CurrentUser) -> dict:
    """Task 4.3: my blob bytes against my quota, and the render cache against its cap."""
    return cache.storage_report(db, user, cache_cap_gb=request.app.state.settings.render_cache_gb)
