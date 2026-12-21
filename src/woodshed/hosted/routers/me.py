"""`GET /auth/me`: who am I. Public: signed out is a 200 `{"signed_in": false}`, so the
front end can ask without being redirected. Never returns `google_sub`."""

from __future__ import annotations

from fastapi import APIRouter, Request

from ..auth.deps import CurrentUser, Db, optional_session
from ..storage import cache

router = APIRouter(tags=["me"])

# Everything that needs a device, a local capture or the old library scan is hidden in v1
# (docs/09 sections 6.6 and 9, task 2.9): the client hides, not disables, what is false.
CAPABILITIES = {"devices": False, "capture": False, "library_scan": False,
                "spotify_import": False}


@router.get("/auth/me")
def get_me(request: Request, db: Db) -> dict:
    auth = optional_session(request, db)
    if auth is None:
        return {"signed_in": False}
    user = auth.user
    return {
        "signed_in": True,
        "user": {"id": user.id, "email": user.email, "display_name": user.display_name},
        "capabilities": dict(CAPABILITIES),
    }


@router.get("/me/storage")
def get_storage(request: Request, db: Db, user: CurrentUser) -> dict:
    """Task 4.3: my blob bytes against my quota, and the render cache against its cap."""
    return cache.storage_report(db, user, cache_cap_gb=request.app.state.settings.render_cache_gb)
