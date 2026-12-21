# Woodshed / "practice" in one container: the server serves the web UI at / and the API under
# /api/v1. Built on the VPS by scripts/deploy-production.ps1 (docs/deploy-practice.md).
# NOT RUN YET: written unattended, never built. Review before the first deploy.
FROM python:3.12-slim

# ffmpeg: decode/encode; rubberband-cli: the time-stretch/pitch renders (docs/03-audio-engine.md).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg rubberband-cli \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.9.22 /uv /bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app

# Dependencies first, so a code-only change reuses this layer. --no-default-groups leaves out
# the `dev` group (pytest, ruff) and the `local` group (demucs/torch and pyaudiowpatch, which
# cannot install on Linux): the server needs neither (pyproject.toml, docs/09 task 1.1).
# The workspace member must be present before the first sync: the server imports its
# protocol models (practice_agent.protocol), docs/09 section 6.3.
COPY agent/ ./agent/
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-default-groups --no-install-project
COPY src/ ./src/
COPY web/ ./web/
RUN uv sync --frozen --no-default-groups

# Non-root. /data (named volume: SQLite db, audio, cache) and /backups (host bind mount, chown
# 10001 on the host) belong to it. NO repo content (songs/, practice/, capture/) is ever copied
# in: it is commercial audio and the personal ledger (see .dockerignore).
RUN useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin practice \
    && mkdir -p /data /backups && chown practice:practice /data /backups
USER practice

# PRACTICE_DATA_DIR/practice.db is the database file (src/woodshed/hosted/settings.py: db_path);
# scripts/backup-db.sh snapshots the same name.
ARG GIT_REF=unknown
ENV PRACTICE_GIT_REF=$GIT_REF \
    PRACTICE_HOST=0.0.0.0 \
    PRACTICE_PORT=8000 \
    PRACTICE_DATA_DIR=/data \
    PRACTICE_BACKUP_DIR=/backups \
    PRACTICE_WEB_DIR=/app/web \
    PATH=/app/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["/app/.venv/bin/python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health', timeout=4)"]
# The console script from pyproject.toml [project.scripts]. One uvicorn worker only (in-process
# locks). The venv's entry point, not `uv run` (which would try to sync at start).
CMD ["/app/.venv/bin/practice-server"]
