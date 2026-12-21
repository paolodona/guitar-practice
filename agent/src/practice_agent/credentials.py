"""credentials.json: the server URL and the bearer token (docs/09 section 6.2).

The file is created empty, restricted to the current user, and only then written, so the token
is never on disk under a permissive ACL. The token is never printed or logged."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass

from . import paths
from .errors import AgentError
from .security import SecurityError, restrict_to_user


@dataclass(frozen=True)
class Credentials:
    server: str
    token: str
    label: str = ""

    def __repr__(self) -> str:  # never leak the token through a stray repr or traceback
        return f"Credentials(server={self.server!r}, token=<hidden>, label={self.label!r})"


def save(creds: Credentials) -> None:
    directory = paths.config_dir()
    directory.mkdir(parents=True, exist_ok=True)
    target = paths.credentials_path()
    try:
        restrict_to_user(directory, directory=True)
        if os.name == "nt":
            target.write_text("", encoding="utf-8")
            restrict_to_user(target)
            target.write_text(_dump(creds), encoding="utf-8")
        else:
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                os.fchmod(fh.fileno(), 0o600)
                fh.write(_dump(creds))
    except SecurityError as exc:
        target.unlink(missing_ok=True)  # never leave a token (or an empty file) behind loosely
        raise AgentError(f"could not restrict the credentials file to your user: {exc}") from exc


def _dump(creds: Credentials) -> str:
    return json.dumps({"server": creds.server, "token": creds.token, "label": creds.label})


def load() -> Credentials:
    path = paths.credentials_path()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return Credentials(server=raw["server"], token=raw["token"], label=raw.get("label", ""))
    except FileNotFoundError:
        raise AgentError(
            "not paired yet: run `practice-agent pair <CODE> --server <URL>`"
        ) from None
    except (ValueError, KeyError, TypeError):
        raise AgentError(
            f"{path} is unreadable: pair again with `practice-agent pair <CODE> --server <URL>`"
        ) from None
