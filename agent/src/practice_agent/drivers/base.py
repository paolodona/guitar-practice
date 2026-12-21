"""The Driver / Device protocols (docs/09 section 6.3).

A driver is discovered through the entry-point group `practice_agent.drivers`; each entry point
names a class (or zero-argument factory) whose instances satisfy `Driver`. Extension point for
the gx100 driver (task 5.4, lives with the gx100 repo): ship a package that declares

    [project.entry-points."practice_agent.drivers"]
    gx100 = "my_package:Gx100Driver"

Nothing in the agent core knows a driver by name. Drivers never map input to actions: they emit
raw `InputEvent`s and the browser decides what a footswitch means."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import ClassVar, Literal, Protocol

from ..protocol import DeviceInfo, Patch

ENTRY_POINT_GROUP = "practice_agent.drivers"


@dataclass(frozen=True)
class InputEvent:
    """One raw control message from a device (the wire `input` frame minus its envelope)."""

    device_id: str
    kind: Literal["cc", "pc", "note"]
    channel: int
    number: int
    value: int
    at_ms: int


class Device(Protocol):
    info: DeviceInfo

    def list_patches(self) -> list[Patch]:
        """Local cache; never touches hardware."""

    def sync_patches(self, progress: Callable[[int, int], None]) -> list[Patch]:
        """Explicit, slow, touches hardware."""

    def select_patch(self, patch_id: str) -> None:
        """Only ever called after BOTH toggles passed (the agent checks the local one)."""

    def close(self) -> None: ...


class Driver(Protocol):
    name: ClassVar[str]
    version: ClassVar[str]

    def discover(self) -> list[DeviceInfo]: ...

    def open(self, device_id: str, emit: Callable[[InputEvent], None]) -> Device:
        """`emit` may be called from any thread."""
