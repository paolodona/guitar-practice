"""GET /api/v1/health."""

from __future__ import annotations

from fastapi import APIRouter, Request

router = APIRouter()


@router.get("/health")
def health(request: Request) -> dict:
    return {"ok": True, "git_ref": request.app.state.settings.git_ref}
