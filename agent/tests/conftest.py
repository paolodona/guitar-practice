"""Shared fixture: an isolated agent home. No real network, no pedal, no MIDI."""

from __future__ import annotations

import pytest


@pytest.fixture(autouse=True)
def agent_home(tmp_path, monkeypatch):
    home = tmp_path / "agent-home"
    monkeypatch.setenv("PRACTICE_AGENT_HOME", str(home))
    return home
