"""docs/09 task 1.2: settings, app factory, health, entry point."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from woodshed.hosted.app import create_app
from woodshed.hosted.settings import Settings


def _settings(tmp_path, **kw) -> Settings:
    return Settings(_env_file=None, data_dir=tmp_path, **kw)


def test_health_reports_git_ref(tmp_path) -> None:
    client = TestClient(create_app(_settings(tmp_path, git_ref="abc1234")))
    res = client.get("/api/v1/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True and body["git_ref"] == "abc1234"


def test_git_ref_comes_from_the_environment(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("PRACTICE_GIT_REF", "deadbee")
    assert Settings(_env_file=None, data_dir=tmp_path).git_ref == "deadbee"


def test_production_refuses_to_start_without_public_url(tmp_path) -> None:
    with pytest.raises(ValidationError, match="PUBLIC_URL"):
        _settings(tmp_path, env="production")


def test_production_with_public_url_is_fine(tmp_path) -> None:
    s = _settings(tmp_path, env="production", public_url="https://practice.example.com")
    assert s.public_url == "https://practice.example.com"


def test_development_needs_no_public_url(tmp_path) -> None:
    assert _settings(tmp_path).env == "development"


def test_documented_defaults(tmp_path) -> None:
    s = _settings(tmp_path)
    assert (s.render_cache_gb, s.max_upload_mb, s.render_workers) == (6, 95, 1)


def test_main_runs_uvicorn_with_one_worker(tmp_path, monkeypatch) -> None:
    """One worker is load-bearing (docs/09 section 2, Layering)."""
    import uvicorn

    from woodshed.hosted import __main__ as entry

    calls = {}
    monkeypatch.setattr(uvicorn, "run", lambda *a, **kw: calls.update(args=a, kw=kw))
    monkeypatch.setenv("PRACTICE_DATA_DIR", str(tmp_path))
    entry.main()
    assert calls["kw"]["workers"] == 1
    assert calls["kw"]["port"] == 8000


def test_script_entry_is_declared() -> None:
    import tomllib
    from pathlib import Path

    data = tomllib.loads((Path(__file__).parents[2] / "pyproject.toml").read_text("utf-8"))
    assert data["project"]["scripts"]["practice-server"] == "woodshed.hosted.__main__:main"


# Rubber Band 3 is the engine the pitch-preserving renders are tuned for (docs/03-audio-engine.md:
# --fine, --formant). An older binary renders without an error and sounds wrong, so the check
# lives in /health, where the deploy script looks, and not at render time.
@pytest.mark.parametrize("text, expected", [
    ("4.0.0\n", (4, 0, 0)), ("3.3.0", (3, 3, 0)), ("2.0.2\n", (2, 0, 2)),
    ("Rubber Band command-line utility version 1.9\n", (1, 9, 0)), ("banana", None), ("", None),
])
def test_rubberband_version_is_parsed(text, expected) -> None:
    from woodshed.hosted import toolcheck

    assert toolcheck.parse_version(text) == expected


def _client_with(tmp_path, monkeypatch, version):
    from woodshed.hosted import toolcheck

    monkeypatch.setattr(toolcheck, "rubberband_version_text", lambda: version)
    toolcheck.rubberband_status.cache_clear()
    return TestClient(create_app(_settings(tmp_path, git_ref="abc1234")))


def test_health_reports_a_good_rubberband(tmp_path, monkeypatch) -> None:
    body = _client_with(tmp_path, monkeypatch, "4.0.0\n").get("/api/v1/health").json()
    assert body["ok"] is True
    assert body["rubberband"] == {"version": "4.0.0", "ok": True}


def test_health_flags_rubberband_older_than_3(tmp_path, monkeypatch) -> None:
    res = _client_with(tmp_path, monkeypatch, "2.0.2\n").get("/api/v1/health")
    body = res.json()
    assert res.status_code == 200  # the site stays up; the deploy script is what fails loudly
    assert body["ok"] is False
    assert body["rubberband"]["ok"] is False and body["rubberband"]["version"] == "2.0.2"
    assert "3" in body["problems"][0]


def test_health_flags_a_missing_rubberband(tmp_path, monkeypatch) -> None:
    body = _client_with(tmp_path, monkeypatch, None).get("/api/v1/health").json()
    assert body["ok"] is False and body["rubberband"] == {"version": None, "ok": False}
    assert "not found" in body["problems"][0]
