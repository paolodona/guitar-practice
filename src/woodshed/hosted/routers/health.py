"""GET /api/v1/health.

200 whenever the process is up: the site must not go dark because a tool is old. `ok` is the
verdict, and `deploy-production.ps1` waits for `ok` to be true as well as the right `git_ref`."""

from __future__ import annotations

from fastapi import APIRouter, Request

from .. import toolcheck

router = APIRouter()


@router.get("/health")
def health(request: Request) -> dict:
    problems = toolcheck.problems()
    body = {"ok": not problems, "git_ref": request.app.state.settings.git_ref,
            "rubberband": toolcheck.rubberband_status()}
    if problems:
        body["problems"] = problems
    return body
