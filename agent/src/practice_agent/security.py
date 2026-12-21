"""Make a file or directory readable by the current user only.

Windows: `icacls <path> /inheritance:r /grant:r <user>:F` (inheritance removed, so Users and
Administrators lose access). POSIX: chmod 600 for files, 700 for directories. A failure raises
`SecurityError`; callers must not have written the secret yet."""

from __future__ import annotations

import getpass
import os
import subprocess
from pathlib import Path


class SecurityError(RuntimeError):
    pass


def current_user() -> str:
    return getpass.getuser()


def restrict_to_user(path: Path, *, directory: bool = False) -> None:
    if os.name == "nt":
        grant = f"{current_user()}:(OI)(CI)F" if directory else f"{current_user()}:F"
        try:
            proc = subprocess.run(
                ["icacls", str(path), "/inheritance:r", "/grant:r", grant],
                capture_output=True, text=True, check=False,
            )
        except OSError as exc:
            raise SecurityError(f"cannot run icacls: {exc}") from exc
        if proc.returncode != 0:
            raise SecurityError(f"icacls failed for {path}: {proc.stdout.strip()}")
    else:
        try:
            os.chmod(path, 0o700 if directory else 0o600)
        except OSError as exc:
            raise SecurityError(f"chmod failed for {path}: {exc}") from exc
