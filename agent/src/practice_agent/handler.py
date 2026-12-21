"""Dispatch of server requests to devices (docs/09 section 6.4, 6.5).

Exactly one `result` per `req_id`. Error codes: pc_disabled_locally, no_device, timeout,
driver_error. A `select_patch` with the local toggle off is answered `pc_disabled_locally`
and the driver is never called: that is key 2 of two, and the server's key 1 does not matter here.

Driver calls are blocking, so they run in a worker thread under a timeout. A call that times out
cannot be killed; its thread finishes in the background and its outcome is discarded."""

from __future__ import annotations

import asyncio
import sys
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from . import config
from . import protocol as proto
from .drivers.base import Device, Driver, InputEvent

Send = Callable[[dict[str, Any]], Awaitable[None]]


@dataclass
class Timeouts:
    list_patches: float = 10.0
    sync_patches: float = 180.0  # the pedal steps through 128 memories
    select_patch: float = 5.0


@dataclass
class Devices:
    """The opened devices of every driver, and the sink for their raw input."""

    drivers: list[Driver]
    timeouts: Timeouts = field(default_factory=Timeouts)
    devices: dict[str, Device] = field(default_factory=dict)
    sink: Callable[[InputEvent], None] | None = None  # set by the live session, None offline
    _loop: asyncio.AbstractEventLoop | None = None

    def open_all(self) -> None:
        self._loop = asyncio.get_running_loop()
        for driver in self.drivers:
            try:
                infos = driver.discover()
            except Exception as exc:
                print(f"practice-agent: {driver.name}: discover failed: {exc}", file=sys.stderr)
                continue
            for info in infos:
                try:
                    self.devices[info.device_id] = driver.open(info.device_id, self._emit)
                except Exception as exc:
                    print(f"practice-agent: {driver.name}: cannot open {info.device_id}: {exc}",
                          file=sys.stderr)

    def close_all(self) -> None:
        for device in self.devices.values():
            try:
                device.close()
            except Exception:
                pass
        self.devices.clear()

    def _emit(self, event: InputEvent) -> None:  # any thread
        loop = self._loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(self._deliver, event)

    def _deliver(self, event: InputEvent) -> None:
        if self.sink is not None:
            self.sink(event)

    def report(self) -> proto.Devices:
        return proto.Devices(devices=[
            proto.DeviceReport(
                **d.info.model_dump(), pc_allowed_locally=config.pc_allowed(d.info.driver)
            )
            for d in self.devices.values()
        ])

    def hello_drivers(self) -> list[proto.DriverInfo]:
        return [proto.DriverInfo(name=d.name, version=d.version) for d in self.drivers]


def input_frame(event: InputEvent) -> dict[str, Any]:
    """Raw, never an action: the wire `input` frame is the event and nothing else."""
    return proto.dump(proto.Input(
        device_id=event.device_id, kind=event.kind, channel=event.channel,
        number=event.number, value=event.value, at_ms=event.at_ms,
    ))


def _ok(req_id: str, data: Any = None) -> dict[str, Any]:
    return proto.dump(proto.Result(req_id=req_id, ok=True, data=data))


def _err(req_id: str, code: str, message: str = "") -> dict[str, Any]:
    return proto.dump(proto.Result(
        req_id=req_id, ok=False, error=proto.ErrorBody(code=code, message=message)  # type: ignore[arg-type]
    ))


def _patches(patches: list[proto.Patch]) -> dict[str, Any]:
    return {"patches": [p.model_dump(mode="json") for p in patches]}


async def handle_request(devices: Devices, msg: Any, send: Send) -> None:
    """Answer one `list_patches` / `sync_patches` / `select_patch` with exactly one result."""
    req_id = msg.req_id
    device = devices.devices.get(msg.device_id)
    if device is None:
        await send(_err(req_id, "no_device", f"no such device: {msg.device_id}"))
        return
    if msg.type == "select_patch" and not config.pc_allowed(device.info.driver):
        await send(_err(
            req_id, "pc_disabled_locally",
            f"run `practice-agent allow-pc {device.info.driver} on` on this PC",
        ))
        return

    loop = asyncio.get_running_loop()
    progress_q: asyncio.Queue[tuple[int, int] | None] = asyncio.Queue()
    timeout = getattr(devices.timeouts, msg.type)

    def work() -> Any:
        if msg.type == "list_patches":
            return _patches(device.list_patches())
        if msg.type == "sync_patches":
            def progress(done: int, total: int) -> None:
                loop.call_soon_threadsafe(progress_q.put_nowait, (done, total))
            return _patches(device.sync_patches(progress))
        device.select_patch(msg.patch_id)
        return {"patch_id": msg.patch_id}

    async def drain() -> None:
        while (item := await progress_q.get()) is not None:
            await send(proto.dump(proto.Progress(req_id=req_id, done=item[0], total=item[1])))

    drainer = asyncio.create_task(drain())
    try:
        data = await asyncio.wait_for(asyncio.to_thread(work), timeout)
        outcome = _ok(req_id, data)
    except TimeoutError:
        outcome = _err(req_id, "timeout", f"{msg.type} took longer than {timeout:g}s")
    except Exception as exc:
        outcome = _err(req_id, "driver_error", str(exc) or type(exc).__name__)
    progress_q.put_nowait(None)
    await drainer
    await send(outcome)
