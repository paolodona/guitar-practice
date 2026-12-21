"""Load drivers from the `practice_agent.drivers` entry-point group."""

from __future__ import annotations

import sys
from importlib.metadata import entry_points

from .base import ENTRY_POINT_GROUP, Driver


def load_drivers() -> list[Driver]:
    drivers: list[Driver] = []
    for ep in entry_points(group=ENTRY_POINT_GROUP):
        try:
            drivers.append(ep.load()())
        except Exception as exc:  # a broken driver must not take the others down
            print(f"practice-agent: driver {ep.name!r} failed to load: {exc}", file=sys.stderr)
    return drivers
