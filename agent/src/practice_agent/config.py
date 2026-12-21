"""The agent's own config: the local Program Change toggle, key 2 of docs/09 section 6.5.

`allow_pc` maps driver name -> bool and every driver defaults to OFF. It is read from disk at
the moment of each `select_patch`, so `allow-pc <driver> off` takes effect without a restart."""

from __future__ import annotations

import json
import re

from . import paths
from .errors import AgentError

_NAME = re.compile(r"^[a-z0-9][a-z0-9_-]*$")


def _read() -> dict:
    try:
        data = json.loads(paths.config_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def pc_allowed(driver: str) -> bool:
    allow = _read().get("allow_pc")
    return isinstance(allow, dict) and allow.get(driver) is True


def set_pc_allowed(driver: str, allowed: bool) -> None:
    if not _NAME.match(driver):
        raise AgentError(f"not a driver name: {driver!r} (lowercase letters, digits, - and _)")
    data = _read()
    allow = data.get("allow_pc") if isinstance(data.get("allow_pc"), dict) else {}
    allow[driver] = bool(allowed)
    data["allow_pc"] = allow
    paths.config_dir().mkdir(parents=True, exist_ok=True)
    paths.config_path().write_text(json.dumps(data, indent=2), encoding="utf-8")


def all_pc_settings() -> dict[str, bool]:
    allow = _read().get("allow_pc")
    return {k: v is True for k, v in allow.items()} if isinstance(allow, dict) else {}
