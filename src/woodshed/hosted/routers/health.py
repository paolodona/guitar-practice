"""GET /api/v1/health.

200 whenever the process is up: the site must not go dark because a tool is old. `ok` is the
verdict, and `deploy-production.ps1` waits for `ok` to be true as well as the right `git_ref`."""

from __future__ import annotations

from fastapi import APIRouter, Request

from .. import toolcheck
from ..backup import list_snapshots

router = APIRouter()


@router.get("/health")
def health(request: Request) -> dict:
    settings = request.app.state.settings
    problems = list(toolcheck.problems())
    if request.app.state.backup_error:
        problems.append(request.app.state.backup_error)
    body = {"ok": not problems, "git_ref": settings.git_ref,
            "rubberband": toolcheck.rubberband_status()}
    if settings.backup_dir is not None:
        snapshots = list_snapshots(settings.backup_dir)
        body["backup"] = {"latest": snapshots[0].day if snapshots else None}
    if problems:
        body["problems"] = problems
    return body
