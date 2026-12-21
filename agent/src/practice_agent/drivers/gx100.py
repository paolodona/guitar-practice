"""The BOSS GX-100 driver (docs/09 section 6.3, task 5.4).

Hardware-verified rules (docs/05-foot-control.md, `gx100` repo unknowns #28), all load-bearing:

* **`select_patch` is a bare Program Change 0-127 and nothing else.** `PC n` loads memory `n`
  directly. Bank Select (CC#0 / CC#32) is **never** sent: that pair left the unit unresponsive
  to SysEx until its power was pulled. The link seam below has no control-change method at all,
  so there is nothing here that could send one even by accident. Memories past `U32-4` (and
  every P-bank preset) are unreachable this way and are refused, not clamped.
* **The playing port, not `DAW CTRL`.** Only the playing port selects memories; `DAW CTRL` is
  the fallback and the log says so. Both choices are logged.
* **`list_patches` reads a local cache and never touches hardware.** The cache is
  `gx100-patches.json` in the agent's own directory, written only by `sync_patches`.
* **`sync_patches` is the slow explicit read** (today's `woodshed.gx100_sync.sync_patch_names`):
  reading a memory's name means loading it, so it steps through all 128 memories over SysEx
  (CurrentPatchNum write + edit-buffer name read, with the settle wait measured in the `gx100`
  repo) and **always** puts the pedal back on the patch it started on, success or failure.
* Whether a Program Change may be sent at all is the agent's local toggle, checked by the
  handler before this driver is called (docs/09 section 6.5). Not repeated here.

**Layering.** `mido` and `gx100lab` (the `gx100` repo's light core: `gx100lab.device`) are the
optional `[gx100]` extra. They are imported only inside `MidoBackend`, only when a port is
actually listed or opened, so the agent core, this module and its tests work without them. A
missing extra is a `Gx100Error` that names the installer (`uv pip install`), not an
`ImportError`. Everything else is plain orchestration over two small seams, `Backend` (port
names, opening a link) and `PedalLink` (the messages the pedal can be sent), which the tests
fake; `MidoBackend` is the only thing hardware can disagree with."""

from __future__ import annotations

import json
import logging
import os
import queue
import threading
import time
from collections.abc import Callable, Iterator
from typing import ClassVar, Protocol

from ..paths import config_dir
from ..protocol import DeviceInfo, Patch
from .base import Device, InputEvent

log = logging.getLogger("practice_agent.gx100")

DRIVER_NAME = "gx100"
DEVICE_ID = "gx100"
#: A bare Program Change is 7 bit, and no Bank Select is ever sent: 0-127 is the whole range.
MAX_PC = 127
#: CurrentPatchNum (SysEx) can address every memory the unit has; used to restore a start patch
#: that only SysEx can reach (a P-bank preset), never for selecting.
MAX_MEMORY = 299
GX_HINTS = ("gx-100", "gx100", "boss gx")
DAW_HINT = "daw ctrl"
CACHE_NAME = "gx100-patches.json"

INSTALL_HINT = (
    "the GX-100 driver needs its extra: `uv pip install -e .\\agent[gx100]` from the "
    "guitar-practice checkout, and the gx100 repo's protocol code installed alongside "
    "(`uv pip install -e <path to your gx100 checkout>` - see agent/README.md)"
)


class Gx100Error(RuntimeError):
    """Anything the driver refuses or the pedal fails to do; the message says what to do next.
    The handler maps every exception to `driver_error` with `str(exc)` as the message."""


# ── memory names <-> Program Change numbers ─────────────────────────────────────


def memory_to_index(memory: str) -> int:
    """``"U01-1"`` -> 0 ... ``"U32-4"`` -> 127: the Program Change number that selects
    *memory* directly (an identity: no PROGRAM MAP, no Bank Select)."""
    text = memory.strip().upper() if isinstance(memory, str) else ""
    bank_text, _, slot_text = text[1:].partition("-") if text[:1] == "U" else ("", "", "")
    if not bank_text.isdigit() or not slot_text.isdigit():
        raise Gx100Error(
            f"not a GX-100 memory a Program Change can reach: {memory!r} - expected "
            "U01-1..U32-4 (P-bank presets and anything past U32-4 need SysEx, which "
            "select_patch never sends)"
        )
    bank, slot = int(bank_text), int(slot_text)
    if not 1 <= bank <= 32 or not 1 <= slot <= 4:
        raise Gx100Error(
            f"{memory!r} is outside U01-1..U32-4, the only memories a bare Program Change "
            "(0-127) can reach. Bank Select is never sent - this pedal does not survive it"
        )
    return (bank - 1) * 4 + (slot - 1)


def index_to_memory(index: int) -> str:
    if not 0 <= index <= MAX_PC:
        raise Gx100Error(f"program change {index} outside 0-{MAX_PC}")
    return f"U{index // 4 + 1:02d}-{index % 4 + 1}"


# ── the seams ───────────────────────────────────────────────────────────────────


class PedalLink(Protocol):
    """Everything the driver can say to the pedal. Deliberately small, and deliberately with no
    control-change method: CC#0 / CC#32 must be unsendable, not merely unsent."""

    def program_change(self, program: int) -> None:
        """Send one bare Program Change (the caller has already range-checked it)."""

    def write_patch_number(self, number: int) -> None:
        """SysEx write of CurrentPatchNum: load memory *number* (0-299), as pressing a patch
        button would. Used only by sync_patches."""

    def read_patch_number(self) -> int: ...

    def read_patch_name(self) -> str:
        """The edit buffer's name field for whatever is loaded now, trimmed."""

    def close(self) -> None: ...


class Backend(Protocol):
    def port_names(self) -> tuple[list[str], list[str]]:
        """(input names, output names). Raises Gx100Error when there is no MIDI backend."""

    def open_link(
        self, port_in: str, port_out: str, on_input: Callable[[str, int, int, int], None]
    ) -> PedalLink:
        """Open both ports. `on_input(kind, channel, number, value)` gets raw non-SysEx input
        and may be called from any thread."""


# ── port choice ─────────────────────────────────────────────────────────────────


def _is_gx(name: str) -> bool:
    lowered = name.lower()
    return any(hint in lowered for hint in GX_HINTS)


def choose_port(names: list[str], direction: str) -> str | None:
    """The GX-100's playing port if there is one, else its `DAW CTRL` port, else None.
    Logs which it chose: a wrong port is silent (the message goes nowhere and nothing errors),
    which is exactly the failure that made this log necessary (docs/05-foot-control.md)."""
    candidates = [n for n in names if _is_gx(n)]
    playing = [n for n in candidates if DAW_HINT not in n.lower()]
    if playing:
        chosen = playing[0]
        log.info("gx100: %s port: chose %r (the playing port) from %s", direction, chosen, names)
        return chosen
    if candidates:
        chosen = candidates[0]
        log.warning(
            "gx100: %s port: only %r found - that is the DAW CTRL port, which does not select "
            "memories. Plug the pedal in over its playing port (%s)", direction, chosen, names,
        )
        return chosen
    log.info("gx100: %s port: no GX-100 among %s", direction, names)
    return None


# ── the local cache ─────────────────────────────────────────────────────────────


def _cache_path():
    return config_dir() / CACHE_NAME


def _read_cache() -> list[Patch]:
    try:
        data = json.loads(_cache_path().read_text(encoding="utf-8"))
        raw = data["patches"]
    except (OSError, ValueError, KeyError, TypeError):
        return []
    patches: list[Patch] = []
    for item in raw if isinstance(raw, list) else []:
        try:
            patches.append(Patch.model_validate(item))
        except ValueError:
            continue  # one bad entry must not hide the rest
    return patches


def _write_cache(patches: list[Patch]) -> None:
    path = _cache_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    payload = {"patches": [p.model_dump(mode="json") for p in patches]}
    tmp.write_text(json.dumps(payload, indent=1), encoding="utf-8")
    os.replace(tmp, path)  # a crash mid-write never leaves half a cache


# ── the device ──────────────────────────────────────────────────────────────────


class Gx100Device:
    def __init__(
        self,
        info: DeviceInfo,
        link: PedalLink,
        *,
        settle_s: float,
        timeout_s: float,
        clock: Callable[[], float],
        sleep: Callable[[float], None],
    ):
        self.info = info
        self._link: PedalLink | None = link
        self._settle_s = settle_s
        self._timeout_s = timeout_s
        self._clock = clock
        self._sleep = sleep
        self._busy = threading.Lock()  # held for the whole of a sync

    def _open_link(self) -> PedalLink:
        if self._link is None:
            raise Gx100Error("the GX-100 device is closed")
        return self._link

    # -- Device protocol --------------------------------------------------------------
    def list_patches(self) -> list[Patch]:
        """Local cache only. Never touches the link, so it is safe at any time, mid-sync
        included, and works with the pedal unplugged."""
        return _read_cache()

    def select_patch(self, patch_id: str) -> None:
        self.program_change(memory_to_index(patch_id))

    def program_change(self, program: int) -> None:
        """Send one bare Program Change. 0-127 only; anything else is refused before a byte
        is sent (a Program Change is 7 bit, and Bank Select is never the answer)."""
        if isinstance(program, bool) or not isinstance(program, int):
            raise Gx100Error(f"a Program Change number is an integer 0-{MAX_PC}, not {program!r}")
        if not 0 <= program <= MAX_PC:
            raise Gx100Error(
                f"Program Change {program} is outside 0-{MAX_PC}: a bare Program Change is 7 "
                "bit and Bank Select is never sent"
            )
        link = self._open_link()
        if not self._busy.acquire(blocking=False):
            raise Gx100Error(
                "a patch sync is stepping through the pedal's memories - wait for it to "
                "finish before selecting a patch"
            )
        try:
            link.program_change(program)
        finally:
            self._busy.release()
        log.info("gx100: sent Program Change %d (%s)", program, index_to_memory(program))

    def sync_patches(self, progress: Callable[[int, int], None]) -> list[Patch]:
        """Read every memory's name off the pedal. Slow (the pedal visibly steps through 128
        memories), explicit, and it ALWAYS puts the pedal back on the patch it started on - a
        read that fails midway restores too, and the read's error is the one reported."""
        link = self._open_link()
        if not self._busy.acquire(blocking=False):
            raise Gx100Error("a patch sync is already running")
        try:
            original = link.read_patch_number()
            total = MAX_PC + 1
            patches: list[Patch] = []
            try:
                for index in range(total):
                    name = self._load_and_read_name(link, index)
                    patches.append(Patch(id=index_to_memory(index), name=name, index=index))
                    progress(index + 1, total)
            except BaseException:
                self._restore_quietly(link, original)
                raise
            try:
                self._load_and_read_name(link, original)
            except Exception as exc:
                raise Gx100Error(
                    f"read all {total} names, but could not put the pedal back on memory "
                    f"{original}: {exc}. Select your patch by hand"
                ) from exc
            _write_cache(patches)  # only a complete, restored sync replaces the cache
            return patches
        finally:
            self._busy.release()

    def close(self) -> None:
        link, self._link = self._link, None
        if link is not None:
            try:
                link.close()
            except Exception:  # a shutdown path must never raise
                log.debug("gx100: closing the link failed", exc_info=True)

    # -- internals --------------------------------------------------------------------
    def _restore_quietly(self, link: PedalLink, original: int) -> None:
        try:
            self._load_and_read_name(link, original)
        except Exception as exc:
            log.error(
                "gx100: could not restore memory %d after a failed sync (%s) - the pedal may be "
                "on another patch", original, exc,
            )

    def _load_and_read_name(self, link: PedalLink, number: int) -> str:
        """Load memory *number* and return its name once the edit buffer has settled.

        Timing from the gx100 repo's measurement: CurrentPatchNum reports the new value within
        16 ms but the edit buffer holds the new patch only after 530-640 ms, so this polls
        until two reads agree on a name AND `settle_s` has passed - stability alone is not
        enough, because for the first half-second the previous patch's name is perfectly
        stable too."""
        if not 0 <= number <= MAX_MEMORY:
            raise Gx100Error(f"memory index {number} is outside 0..{MAX_MEMORY}")
        link.write_patch_number(number)
        deadline = self._clock() + self._timeout_s
        floor = self._clock() + self._settle_s
        previous: str | None = None
        while self._clock() < deadline:
            name = link.read_patch_name()
            if name == previous and self._clock() >= floor:
                return name
            previous = name
            self._sleep(0.05)
        raise Gx100Error(
            f"memory {number} did not settle within {self._timeout_s:.1f}s - the edit buffer "
            "was still changing, so nothing read after it is trustworthy"
        )


class Gx100Driver:
    name: ClassVar[str] = DRIVER_NAME
    version: ClassVar[str] = "0.1.0"

    def __init__(
        self,
        backend: Backend | None = None,
        *,
        channel: int = 0,
        settle_s: float = 0.9,
        timeout_s: float = 5.0,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._backend: Backend = backend or MidoBackend(channel=channel)
        self._settle_s = settle_s
        self._timeout_s = timeout_s
        self._clock = clock
        self._sleep = sleep
        self._ports: dict[str, tuple[str, str]] = {}

    def discover(self) -> list[DeviceInfo]:
        """List port names only; opens nothing."""
        inputs, outputs = self._backend.port_names()
        port_in = choose_port(inputs, "input")
        port_out = choose_port(outputs, "output")
        if port_in is None or port_out is None:
            log.info("gx100: no GX-100 found (inputs %s, outputs %s)", inputs, outputs)
            return []
        self._ports[DEVICE_ID] = (port_in, port_out)
        return [
            DeviceInfo(
                device_id=DEVICE_ID, driver=self.name, name=port_out,
                capabilities={"patches", "footswitch"},
            )
        ]

    def open(self, device_id: str, emit: Callable[[InputEvent], None]) -> Device:
        ports = self._ports.get(device_id)
        if ports is None:
            raise Gx100Error(f"unknown GX-100 device {device_id!r}: run discover first")
        started = self._clock()

        def on_input(kind: str, channel: int, number: int, value: int) -> None:
            at_ms = int((self._clock() - started) * 1000)
            emit(InputEvent(device_id, kind, channel, number, value, at_ms))  # type: ignore[arg-type]

        link = self._backend.open_link(ports[0], ports[1], on_input)
        info = DeviceInfo(
            device_id=device_id, driver=self.name, name=ports[1],
            capabilities={"patches", "footswitch"},
        )
        log.info("gx100: opened input %r, output %r", ports[0], ports[1])
        return Gx100Device(
            info, link, settle_s=self._settle_s, timeout_s=self._timeout_s,
            clock=self._clock, sleep=self._sleep,
        )


# ── the real backend: mido + the gx100 repo's protocol code ──────────────────────


class _QueuePort:
    """Gives gx100lab's `MidiTransport` the `iter_pending()` it polls for SysEx replies, while a
    callback owns the real input port (so footswitch messages and replies share one port)."""

    def __init__(self) -> None:
        self._q: queue.SimpleQueue = queue.SimpleQueue()

    def put(self, message) -> None:
        self._q.put(message)

    def iter_pending(self) -> Iterator:
        while True:
            try:
                yield self._q.get_nowait()
            except queue.Empty:
                return


class _MidoLink:
    def __init__(self, mido, sysex, transport, port_in, port_out, channel: int) -> None:
        self._mido, self._sysex = mido, sysex
        self._transport, self._in, self._out = transport, port_in, port_out
        self._channel = channel

    def program_change(self, program: int) -> None:
        # Defence in depth: the device already range-checked, and this is the last stop before
        # the wire.
        if isinstance(program, bool) or not 0 <= program <= MAX_PC:
            raise Gx100Error(f"Program Change {program} is outside 0-{MAX_PC}")
        self._out.send(
            self._mido.Message("program_change", channel=self._channel, program=program)
        )

    def write_patch_number(self, number: int) -> None:
        nibbles = bytes((number >> shift) & 0x0F for shift in (12, 8, 4, 0))
        self._transport.send(self._sysex.dt1(self._sysex.SYSTEM, nibbles))

    def read_patch_number(self) -> int:
        data = self._transport.request(self._sysex.rq1(self._sysex.SYSTEM, 4), 4)
        return sum((b & 0x0F) << shift for b, shift in zip(data, (12, 8, 4, 0), strict=True))

    def read_patch_name(self) -> str:
        size = 16  # a patch's own name is the edit buffer's first 16 bytes
        data = self._transport.request(self._sysex.rq1(self._sysex.EDIT_BUFFER, size), size)
        return data.decode("ascii", "replace").rstrip()

    def close(self) -> None:
        for port in (self._in, self._out):
            try:
                port.close()
            except Exception:  # noqa: BLE001 - a shutdown path must never raise
                log.debug("gx100: closing a MIDI port failed", exc_info=True)


class MidoBackend:
    """The one thing hardware can disagree with. `mido` and `gx100lab` are imported here, when
    needed, and a missing one is an install hint rather than an ImportError."""

    def __init__(self, channel: int = 0) -> None:
        self._channel = channel

    @staticmethod
    def _mido():
        try:
            import mido
        except ImportError as exc:
            raise Gx100Error(f"mido is not installed: {INSTALL_HINT}") from exc
        return mido

    @staticmethod
    def _gx100lab():
        try:
            from gx100lab.device import midi, sysex
        except ImportError as exc:
            raise Gx100Error(f"gx100lab is not installed: {INSTALL_HINT}") from exc
        return midi, sysex

    def port_names(self) -> tuple[list[str], list[str]]:
        mido = self._mido()
        try:
            return list(mido.get_input_names()), list(mido.get_output_names())
        except Exception as exc:  # rtmidi / portmidi / Windows MM each raise something else
            raise Gx100Error(
                f"no MIDI backend on this machine ({exc}). `python-rtmidi` is part of the "
                f"[gx100] extra: {INSTALL_HINT}"
            ) from exc

    def open_link(self, port_in, port_out, on_input) -> PedalLink:
        mido = self._mido()
        lab_midi, sysex = self._gx100lab()
        replies = _QueuePort()

        def callback(message) -> None:
            kind = message.type
            if kind == "sysex":
                replies.put(message)
            elif kind == "control_change":
                on_input("cc", message.channel, message.control, message.value)
            elif kind == "program_change":
                on_input("pc", message.channel, message.program, 0)
            elif kind == "note_on":
                on_input("note", message.channel, message.note, message.velocity)

        real_in = mido.open_input(port_in, callback=callback)
        try:
            real_out = mido.open_output(port_out)
        except Exception:
            real_in.close()
            raise
        transport = lab_midi.MidiTransport(replies, real_out)
        return _MidoLink(mido, sysex, transport, real_in, real_out, self._channel)


# ── entry point ─────────────────────────────────────────────────────────────────


def _extras_missing() -> str | None:
    """None when the `[gx100]` extra is importable, else why not."""
    try:
        import mido  # noqa: F401
    except ImportError:
        return "mido is not installed"
    try:
        from gx100lab.device import midi, sysex  # noqa: F401
    except ImportError:
        return "gx100lab is not installed"
    return None


def load() -> Gx100Driver:
    """The `practice_agent.drivers` entry point. Without the extra, the registry prints one
    line naming the fix and starts the agent with no GX-100 driver."""
    missing = _extras_missing()
    if missing:
        raise Gx100Error(f"{missing}: {INSTALL_HINT}")
    return Gx100Driver()
