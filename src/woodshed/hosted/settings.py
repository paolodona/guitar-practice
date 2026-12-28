"""Hosted-layer settings: `PRACTICE_*` environment variables (docs/09 section 4.1)."""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="PRACTICE_", env_file=".env", extra="ignore")

    env: Literal["development", "production"] = "development"
    data_dir: Path = Path("data")
    web_dir: Path | None = None  # the front end; default is the repo's web/
    public_url: str = ""
    google_client_id: str = ""
    google_client_secret: str = ""
    #: The setlist anybody can read at `/set.json`, by name (the oldest of that name). "" is none.
    public_setlist: str = "RambaSS"
    render_cache_gb: float = 6
    max_upload_mb: int = 95
    render_workers: int = 1
    backup_dir: Path | None = None
    backup_keep: int = 14
    git_ref: str = "dev"
    host: str = "127.0.0.1"
    port: int = 8000

    @model_validator(mode="after")
    def _production_needs_public_url(self) -> Settings:
        if self.env == "production" and not self.public_url:
            raise ValueError("PRACTICE_PUBLIC_URL must be set when PRACTICE_ENV=production")
        return self

    @property
    def db_path(self) -> Path:
        return self.data_dir / "practice.db"
