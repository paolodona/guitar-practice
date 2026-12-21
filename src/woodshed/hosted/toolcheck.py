"""Is the rubberband binary the engine the renders were tuned for?

`docs/03-audio-engine.md` measured the render settings (`--fine`, `--formant`) on Rubber Band 3+.
An older binary does not error: it renders, and the result sounds wrong. So the version is
checked where the deploy script already looks, `GET /api/v1/health`, and not at render time.
Standard library plus `woodshed.tools` only: this runs a subprocess and parses a string.
"""

from __future__ import annotations

import re
import subprocess
from functools import lru_cache

from woodshed.tools import locate_tool

MIN_VERSION = (3, 0, 0)

_VERSION = re.compile(r"(\d+)\.(\d+)(?:\.(\d+))?")


def parse_version(text: str) -> tuple[int, int, int] | None:
    """The first `a.b[.c]` in the text, or None. `rubberband --version` prints just `4.0.0`
    on Debian's build; older ones wrap it in a sentence, so the number is searched for."""
    match = _VERSION.search(text or "")
    if match is None:
        return None
    return int(match[1]), int(match[2]), int(match[3] or 0)


def rubberband_version_text() -> str | None:
    """The raw output of `rubberband --version`, or None when it cannot be run."""
    try:
        path = locate_tool("rubberband").path
        done = subprocess.run([path, "--version"], capture_output=True, text=True,
                              timeout=10, check=False)
    except Exception:  # noqa: BLE001 - missing, not executable, hung: all mean "cannot say"
        return None
    return (done.stdout or "") + (done.stderr or "")


@lru_cache(maxsize=1)
def rubberband_status() -> dict:
    """`{"version": "4.0.0" | None, "ok": bool}`, run once per process (the binary does not
    change under a running container)."""
    raw = rubberband_version_text()
    parsed = parse_version(raw) if raw else None
    if parsed is None:
        return {"version": None, "ok": False}
    return {"version": ".".join(map(str, parsed)), "ok": parsed >= MIN_VERSION}


def problems() -> list[str]:
    status = rubberband_status()
    if status["version"] is None:
        return ["rubberband not found or its version could not be read: renders will fail"]
    if not status["ok"]:
        return [f"rubberband {status['version']} is older than "
                f"{'.'.join(map(str, MIN_VERSION))}: renders would sound wrong"]
    return []
