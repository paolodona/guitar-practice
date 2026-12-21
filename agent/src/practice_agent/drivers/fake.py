"""A driver with no hardware, for tests (every driver ships one, docs/09 section 6.3)."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import ClassVar

from ..protocol import DeviceInfo, Patch
from .base import InputEvent

PATCHES = [Patch(id="U01-1", name="Clean", index=0), Patch(id="U01-2", name="Crunch", index=1)]


class FakeDevice:
    def __init__(self, info: DeviceInfo, emit: Callable[[InputEvent], None], driver: FakeDriver):
        self.info = info
        self.emit = emit
        self._driver = driver
        self.closed = False

    def _call(self, name: str, *args):
        self._driver.calls.append((name, *args))
        if self._driver.delay_s:
            time.sleep(self._driver.delay_s)
        if self._driver.fail_with is not None:
            raise self._driver.fail_with

    def list_patches(self) -> list[Patch]:
        self._call("list_patches")
        return list(PATCHES)

    def sync_patches(self, progress: Callable[[int, int], None]) -> list[Patch]:
        self._call("sync_patches")
        for i in range(1, len(PATCHES) + 1):
            progress(i, len(PATCHES))
        return list(PATCHES)

    def select_patch(self, patch_id: str) -> None:
        self._call("select_patch", patch_id)

    def close(self) -> None:
        self.closed = True


class FakeDriver:
    name: ClassVar[str] = "fake"
    version: ClassVar[str] = "0.0.1"

    def __init__(self) -> None:
        self.calls: list[tuple] = []  # every Device method the agent invoked, in order
        self.devices: dict[str, FakeDevice] = {}
        self.fail_with: Exception | None = None  # make every device call raise this
        self.delay_s: float = 0.0  # make every device call block this long (timeout tests)

    def discover(self) -> list[DeviceInfo]:
        return [
            DeviceInfo(
                device_id="fake-1", driver=self.name, name="Fake pedal",
                capabilities={"patches", "footswitch"},
            )
        ]

    def open(self, device_id: str, emit: Callable[[InputEvent], None]) -> FakeDevice:
        info = next(d for d in self.discover() if d.device_id == device_id)
        device = FakeDevice(info, emit, self)
        self.devices[device_id] = device
        return device

    def inject(self, kind: str = "cc", channel: int = 0, number: int = 80, value: int = 127,
               at_ms: int = 0, device_id: str = "fake-1") -> None:
        """Simulate a footswitch press arriving from the hardware (callable from any thread)."""
        self.devices[device_id].emit(
            InputEvent(device_id, kind, channel, number, value, at_ms)  # type: ignore[arg-type]
        )
