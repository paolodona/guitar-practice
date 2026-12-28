"""`create_app(settings)`: the FastAPI application factory (docs/09 section 4.1)."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from datetime import UTC, datetime
from pathlib import Path

from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import Engine
from sqlmodel import Session

from .auth.deps import Db, optional_session
from .auth.google import GoogleOidc
from .backup import nightly
from .db.session import make_engine, migrate
from .errors import install_error_handlers
from .routers import (
    agent,
    auth,
    dashboard,
    devices,
    fretboard,
    health,
    imports,
    invites,
    live,
    me,
    pairing,
    public_set,
    renders,
    reps,
    sections,
    setlists,
    settings_api,
    songs,
)
from .settings import Settings
from .static import ShellStatic
from .storage.blobs import Probe, probe_audio
from .storage.cache import evict, reconcile

log = logging.getLogger("practice.app")
EVICT_EVERY_S = 3600

# src/woodshed/hosted/app.py -> the repo root is three levels up from this directory.
DEFAULT_WEB_DIR = Path(__file__).resolve().parents[3] / "web"


def create_app(
    settings: Settings | None = None,
    *,
    engine: Engine | None = None,
    oidc: GoogleOidc | None = None,
    probe: Probe | None = None,
) -> FastAPI:
    """`engine`, `oidc` and `probe` are injectable for tests (an in-memory engine, a fake
    JWKS, a stand-in for ffprobe)."""
    settings = settings or Settings()
    # Background upkeep (cache reconcile, hourly eviction, pending analyses) belongs to a real
    # server that owns its database. A test that injects an engine gets none of it.
    background = engine is None
    if engine is None:
        engine = make_engine(settings.db_path)
        migrate(engine)

    def back_up(app: FastAPI) -> None:
        """Today's database snapshot, when a backup folder is configured. A failure is kept
        for `/health` to report; it never takes the server down."""
        if settings.backup_dir is None:
            return
        try:
            nightly(settings.db_path, settings.backup_dir,
                    datetime.now(UTC).strftime("%Y%m%d"), settings.backup_keep)
            app.state.backup_error = None
        except Exception as exc:  # noqa: BLE001 -- upkeep must never take the server down
            log.exception("database backup failed")
            app.state.backup_error = f"database backup failed: {type(exc).__name__}"

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        task = None
        if background:
            from . import jobs

            data_dir = Path(settings.data_dir)
            with Session(engine) as db:
                reconcile(db, data_dir)
            analysis = jobs.JobQueue(workers=1, name="analysis")
            app.state.analysis_queue = analysis
            jobs.reenqueue_pending(engine, analysis, lambda sha: jobs.analysis_job(sha, data_dir))

            # before serving, so /health can say at once whether backups work
            back_up(app)

            async def hourly() -> None:
                while True:
                    await asyncio.sleep(EVICT_EVERY_S)
                    await asyncio.to_thread(back_up, app)
                    try:
                        with Session(engine) as db:
                            evict(db, data_dir, int(settings.render_cache_gb * 1024**3))
                    except Exception:  # noqa: BLE001 -- upkeep must never take the server down
                        log.exception("hourly cache eviction failed")

            task = asyncio.create_task(hourly())
        try:
            yield
        finally:
            if task is not None:
                task.cancel()

    app = FastAPI(
        title="practice", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan
    )
    install_error_handlers(app)
    app.state.settings = settings
    app.state.backup_error = None
    app.state.engine = engine
    app.state.oidc = oidc or GoogleOidc(settings)
    app.state.probe = probe or probe_audio
    app.include_router(health.router, prefix="/api/v1")
    app.include_router(auth.router, prefix="/api/v1")
    app.include_router(me.router, prefix="/api/v1")
    app.include_router(settings_api.router, prefix="/api/v1")
    app.include_router(pairing.router, prefix="/api/v1")
    app.include_router(songs.router, prefix="/api/v1")
    app.include_router(sections.router, prefix="/api/v1")
    app.include_router(reps.router, prefix="/api/v1")
    app.include_router(dashboard.router, prefix="/api/v1")
    app.include_router(fretboard.router, prefix="/api/v1")
    app.include_router(setlists.router, prefix="/api/v1")
    app.include_router(invites.router, prefix="/api/v1")
    app.include_router(invites.page_router)
    app.include_router(public_set.router)  # at the root, and for anybody
    app.include_router(renders.router, prefix="/api/v1")
    app.include_router(live.router, prefix="/api/v1")
    app.include_router(agent.router, prefix="/api/v1")
    app.include_router(devices.router, prefix="/api/v1")
    app.include_router(imports.router, prefix="/api/v1")

    @app.middleware("http")
    async def json_is_no_store(request: Request, call_next) -> Response:
        """Every JSON response is `no-store` (docs/09 section 5.4); audio and renders set
        their own immutable headers and are not JSON."""
        response = await call_next(request)
        if (
            request.url.path.startswith("/api/")
            and response.headers.get("content-type", "").startswith("application/json")
            and "cache-control" not in response.headers
        ):
            response.headers["Cache-Control"] = "no-store"
        return response

    web = Path(settings.web_dir) if settings.web_dir else DEFAULT_WEB_DIR
    no_store = {"Cache-Control": "no-store"}

    @app.get("/", include_in_schema=False)
    def index(request: Request, db: Db) -> Response:
        """The app shell, for a signed-in browser; everyone else goes to the sign-in page."""
        if optional_session(request, db) is None:
            return RedirectResponse("/signin.html", status_code=302, headers=no_store)
        return FileResponse(web / "index.html", headers=no_store)

    @app.get("/signin.html", include_in_schema=False)
    def signin() -> Response:
        return FileResponse(web / "signin.html", headers=no_store)

    # Everything else the shell loads (tokens.css, app.js, fonts) is public static.
    app.mount("/web", ShellStatic(directory=web, check_dir=False), name="web")
    return app
