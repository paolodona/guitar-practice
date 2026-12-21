r"""Where the agent keeps its own files: credentials and config (docs/09 section 6.2).

`%APPDATA%\practice-agent` on Windows, `$XDG_CONFIG_HOME/practice-agent` (or
`~/.config/practice-agent`) elsewhere. `PRACTICE_AGENT_HOME` overrides both, which is what the
tests use so they never touch the real files."""

from __future__ import annotations

import os
from pathlib import Path

ENV_HOME = "PRACTICE_AGENT_HOME"


def config_dir() -> Path:
    override = os.environ.get(ENV_HOME)
    if override:
        return Path(override)
    if os.name == "nt":
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "practice-agent"


def credentials_path() -> Path:
    return config_dir() / "credentials.json"


def config_path() -> Path:
    return config_dir() / "config.json"
