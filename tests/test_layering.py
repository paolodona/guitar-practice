"""The pure modules must import without the hosted layer's dependencies.

docs/09 section 9: `sections`, `ladder`, `ledger`, `clock` and `tuning` are
imported in a subprocess whose import system refuses `fastapi`, `sqlmodel`
and `httpx`. That keeps "the hard maths stays provably pure" true however
many dependencies the server grows.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"

PURE = ("sections", "ladder", "ledger", "clock", "tuning", "fretboard")
BLOCKED = ("fastapi", "sqlmodel", "httpx", "alembic", "starlette", "pydantic_settings")

_SCRIPT = """
import importlib, sys

BLOCKED = {blocked!r}

class _Block:
    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] in BLOCKED:
            raise ImportError("blocked by test_layering: " + name)
        return None

sys.meta_path.insert(0, _Block())
for name in BLOCKED:
    sys.modules.pop(name, None)
importlib.import_module("woodshed.{module}")
leaked = sorted(m for m in sys.modules if m.split(".")[0] in BLOCKED)
assert not leaked, leaked
"""


def _import_blocked(module: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", _SCRIPT.format(blocked=BLOCKED, module=module)],
        capture_output=True,
        text=True,
        env={"PYTHONPATH": str(SRC), "SYSTEMROOT": __import__("os").environ.get("SYSTEMROOT", "")},
    )


def test_the_guard_itself_blocks() -> None:
    """A guard that blocks nothing would pass forever."""
    prelude = _SCRIPT.format(blocked=BLOCKED, module="sections").split("importlib.import_module")[0]
    proc = subprocess.run(
        [sys.executable, "-c", prelude + "\ntry:\n    import fastapi\nexcept ImportError:\n"
         "    print('blocked')\n"],
        capture_output=True,
        text=True,
    )
    assert "blocked" in proc.stdout, proc.stderr


def test_pure_modules_import_without_the_hosted_dependencies() -> None:
    for module in PURE:
        proc = _import_blocked(module)
        assert proc.returncode == 0, f"{module}: {proc.stderr}"
