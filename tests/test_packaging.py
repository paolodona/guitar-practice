"""What `uv sync` with no arguments must install.

Three decisions, asserted rather than commented: **demucs, pyaudiowpatch and
librosa are core dependencies, not extras.** The failure each one fixes is
mechanical, not aesthetic -- `uv run --extra dev pytest` (the quality gate)
re-syncs the environment to exactly the extras named on that line, so a
demucs installed by `uv sync --extra separate` (or a pyaudiowpatch installed
by `uv sync --extra capture`, or a librosa installed by `uv sync --extra
analyze`) was uninstalled again by the very next test run, and the relevant
screen went back to offering an install hint -- or, in librosa's case, a
silent `bpm: 0.0` with no error at all -- for a package that had been
installed twice already.

Pure: stdlib `tomllib`, no import of the package under test.
"""

from __future__ import annotations

import tomllib
from pathlib import Path

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"

#: Heavy packages promoted from an extra to `dependencies` and kept there.
PROMOTED = ("librosa",)

#: Local-machine-only packages (docs/09 task 1.1): a PEP 735 group, not core,
#: so the hosted image (`uv sync --frozen --no-default-groups`) installs no torch.
LOCAL_ONLY = ("demucs", "pyaudiowpatch")

#: What the hosted layer needs (docs/09 section 2, "Layering").
HOSTED_CORE = (
    "fastapi", "uvicorn", "sqlmodel", "alembic", "httpx", "pyjwt",
    "python-multipart", "pydantic-settings",
)

#: Packages that stay genuine extras -- CLAUDE.md's layering rule is about
#: what the pure modules import, and it is unchanged by any promotion above.
STILL_OPTIONAL = ("mido", "python-rtmidi", "pytest", "ruff")


def _pyproject() -> dict:
    return tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))


def _names(requirements: list[str]) -> set[str]:
    """Distribution names out of PEP 508 requirement strings."""
    out = set()
    for requirement in requirements:
        name = requirement.split(";")[0].strip()
        for separator in ("==", ">=", "<=", "~=", "!=", ">", "<", "[", " "):
            name = name.split(separator)[0]
        out.add(name.strip().lower())
    return out


def test_promoted_packages_are_core_dependencies() -> None:
    core = _names(_pyproject()["project"]["dependencies"])
    for name in PROMOTED:
        assert name in core, f"{name!r} should be a core dependency"


def test_no_extra_also_pins_a_promoted_package() -> None:
    """Two homes for one package is how it goes stale: the extra would
    keep its own version floor, and a sync naming the extra would look
    like it was doing something."""
    extras = _pyproject()["project"].get("optional-dependencies", {})
    for extra, requirements in extras.items():
        names = _names(requirements)
        for name in PROMOTED:
            assert name not in names, f"extra {extra!r} still pins {name!r}"


def test_the_remaining_optional_extras_are_still_extras() -> None:
    core = _names(_pyproject()["project"]["dependencies"])
    for still_optional in STILL_OPTIONAL:
        assert still_optional not in core


def test_demucs_and_pyaudiowpatch_are_not_core_dependencies() -> None:
    core = _names(_pyproject()["project"]["dependencies"])
    for name in LOCAL_ONLY:
        assert name not in core, f"{name!r} belongs in the `local` dependency group"


def test_local_group_holds_demucs_and_pyaudiowpatch() -> None:
    groups = _pyproject()["dependency-groups"]
    assert set(LOCAL_ONLY) <= _names(groups["local"])
    win32 = [r for r in groups["local"] if r.lower().startswith("pyaudiowpatch")]
    assert win32 and "win32" in win32[0]


def test_dev_group_holds_pytest_and_ruff() -> None:
    groups = _pyproject()["dependency-groups"]
    assert {"pytest", "ruff"} <= _names(groups["dev"])


def test_default_groups_keep_the_local_machine_whole() -> None:
    assert _pyproject()["tool"]["uv"]["default-groups"] == ["dev", "local"]


def test_hosted_dependencies_are_core() -> None:
    core = _names(_pyproject()["project"]["dependencies"])
    for name in HOSTED_CORE:
        assert name in core, f"{name!r} should be a core dependency"


def test_old_extras_still_exist_for_old_command_lines() -> None:
    extras = _pyproject()["project"]["optional-dependencies"]
    for name in ("analyze", "capture", "separate", "render", "dev"):
        assert name in extras


def test_the_device_agent_is_a_workspace_member_the_server_uses_for_the_protocol() -> None:
    """docs/09 task 5.1: `agent/` is a uv workspace member, and the server depends on it
    (for `practice_agent.protocol` only) without taking its hardware extras."""
    pyproject = _pyproject()
    assert "agent" in pyproject["tool"]["uv"]["workspace"]["members"]
    assert pyproject["tool"]["uv"]["sources"]["practice-agent"] == {"workspace": True}
    assert "practice-agent" in _names(pyproject["project"]["dependencies"])
    agent = tomllib.loads((PYPROJECT.parent / "agent" / "pyproject.toml").read_text("utf-8"))
    assert agent["project"]["name"] == "practice-agent"
    assert _names(agent["project"]["dependencies"]) == {"pydantic", "websockets", "httpx"}
