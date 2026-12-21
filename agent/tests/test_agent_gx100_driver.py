"""The GX-100 driver (docs/09 section 6.3, task 5.4), against fakes only.

No MIDI port is ever opened here and nothing talks to hardware. The seam is `PedalLink` (the
messages the pedal can be sent) and `Backend` (port names + opening a link); both are faked.
The one test that exercises the real `MidoBackend` replaces mido's port functions with an
in-memory unit and is skipped when mido / gx100lab are not installed (they are an extra).

Hardware-verified rules under test (docs/05-foot-control.md): a bare Program Change 0-127 only;
CC#0 / CC#32 never (a CC pair wedged the pedal); the playing port over `DAW CTRL`; a sync always
puts the pedal back on the patch it started on."""

from __future__ import annotations

import asyncio
import json
import logging

import pytest
from agent_helpers import FakeConn
from practice_agent import config, paths
from practice_agent.drivers import gx100
from practice_agent.drivers.base import InputEvent
from practice_agent.drivers.gx100 import Gx100Driver, Gx100Error
from practice_agent.handler import Devices, Timeouts
from practice_agent.session import Session
from practice_agent.transport import Closed

# ── fakes ──────────────────────────────────────────────────────────────────────


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds


class FakePedal:
    """Records every message the driver sends. It has *no* control-change method at all, so a
    driver that wanted to send CC#0/CC#32 would have nothing to send it with."""

    def __init__(self, current=5, fail_at=None, fail_restore=False, lag=0):
        self.current = current
        self.fail_at = fail_at
        self.fail_restore = fail_restore
        self.lag = lag  # reads after a load that still answer with the previous patch's name
        self.log: list[tuple] = []
        self.closed = False
        self._stale = 0
        self._shown_before = current
        self._start = current
        self._poisoned = False  # set once the sync has failed or finished reading memory 127

    def program_change(self, program):
        self.log.append(("pc", program))

    def write_patch_number(self, number):
        self.log.append(("write", number))
        if self.fail_restore and self._poisoned and number == self._start:
            raise RuntimeError("write refused")
        if number == 127:
            self._poisoned = True
        self._shown_before, self.current = self.current, number
        self._stale = self.lag

    def read_patch_number(self):
        self.log.append(("read_number",))
        return self.current

    def read_patch_name(self):
        self.log.append(("read_name",))
        if self.fail_at is not None and self.current == self.fail_at:
            self._poisoned = True
            raise RuntimeError("the GX-100 did not answer within 1.0s")
        if self._stale > 0:
            self._stale -= 1
            return f"PATCH {self._shown_before}"
        return f"PATCH {self.current}"

    def close(self):
        self.closed = True


class FakeBackend:
    def __init__(self, inputs, outputs, pedal=None):
        self.inputs, self.outputs = inputs, outputs
        self.pedal = pedal or FakePedal()
        self.opened: list[tuple[str, str]] = []
        self.on_input = None

    def port_names(self):
        return list(self.inputs), list(self.outputs)

    def open_link(self, port_in, port_out, on_input):
        self.opened.append((port_in, port_out))
        self.on_input = on_input
        return self.pedal


def make(pedal=None, inputs=("GX-100",), outputs=("GX-100",), **kw):
    clock = Clock()
    backend = FakeBackend(list(inputs), list(outputs), pedal)
    settle_s = kw.pop("settle_s", 0.0)
    driver = Gx100Driver(backend, settle_s=settle_s, clock=clock, sleep=clock.sleep, **kw)
    return driver, backend


def open_device(pedal=None, emit=None, **kw):
    driver, backend = make(pedal, **kw)
    (info,) = driver.discover()
    return driver.open(info.device_id, emit or (lambda e: None)), backend


# ── memory arithmetic ──────────────────────────────────────────────────────────


def test_memory_names_map_to_program_changes_0_to_127():
    assert gx100.memory_to_index("U01-1") == 0
    assert gx100.memory_to_index(" u03-2 ") == 9
    assert gx100.memory_to_index("U32-4") == 127
    assert gx100.index_to_memory(0) == "U01-1"
    assert gx100.index_to_memory(127) == "U32-4"
    for i in range(128):
        assert gx100.memory_to_index(gx100.index_to_memory(i)) == i


@pytest.mark.parametrize("bad", ["U33-1", "U00-1", "U01-5", "P01-1", "U1", "", "12", "U01-x"])
def test_unreachable_memories_are_refused_not_clamped(bad):
    with pytest.raises(Gx100Error):
        gx100.memory_to_index(bad)


def test_index_to_memory_refuses_out_of_range():
    for bad in (-1, 128):
        with pytest.raises(Gx100Error):
            gx100.index_to_memory(bad)


# ── discovery: the port decision ───────────────────────────────────────────────


def test_playing_port_is_preferred_over_daw_ctrl_wherever_it_is_listed(caplog):
    for outputs in (
        ["Microsoft GS Wavetable Synth", "GX-100 DAW CTRL", "GX-100"],
        ["GX-100 DAW CTRL", "GX-100"],
        ["GX-100", "GX-100 DAW CTRL"],
    ):
        caplog.clear()
        with caplog.at_level(logging.INFO, logger="practice_agent.gx100"):
            driver, backend = make(
                inputs=["GX-100 DAW CTRL", "GX-100"], outputs=outputs
            )
            (info,) = driver.discover()
        driver.open(info.device_id, lambda e: None)
        assert backend.opened == [("GX-100", "GX-100")]
        assert info.name == "GX-100"
        # it says which port it chose, for both directions
        assert "'GX-100'" in caplog.text and "output" in caplog.text and "input" in caplog.text


def test_daw_ctrl_is_the_fallback_and_the_log_warns_it_cannot_select_patches(caplog):
    with caplog.at_level(logging.INFO, logger="practice_agent.gx100"):
        driver, backend = make(inputs=["GX-100 DAW CTRL"], outputs=["GX-100 DAW CTRL"])
        (info,) = driver.discover()
    driver.open(info.device_id, lambda e: None)
    assert backend.opened == [("GX-100 DAW CTRL", "GX-100 DAW CTRL")]
    assert any(
        r.levelno >= logging.WARNING and "DAW CTRL" in r.getMessage() for r in caplog.records
    )


def test_discover_reports_one_patches_and_footswitch_device():
    driver, _ = make()
    (info,) = driver.discover()
    assert info.driver == "gx100" and info.device_id == "gx100"
    assert info.capabilities == {"patches", "footswitch"}
    assert Gx100Driver.name == "gx100" and Gx100Driver.version


def test_no_gx100_port_means_no_devices_not_an_error(caplog):
    with caplog.at_level(logging.INFO, logger="practice_agent.gx100"):
        driver, backend = make(
            inputs=["Microsoft GS Wavetable Synth"], outputs=["Microsoft GS Wavetable Synth"]
        )
        assert driver.discover() == []
    assert backend.opened == []
    assert "no GX-100" in caplog.text


def test_discover_never_opens_a_port():
    driver, backend = make()
    driver.discover()
    assert backend.opened == []


# ── select_patch: a bare Program Change 0-127 and nothing else ─────────────────


def test_select_patch_sends_exactly_one_bare_program_change():
    device, backend = open_device()
    device.select_patch("U03-2")
    assert backend.pedal.log == [("pc", 9)]


@pytest.mark.parametrize("number", [0, 1, 126, 127])
def test_program_change_accepts_the_whole_7_bit_range(number):
    device, backend = open_device()
    device.program_change(number)
    assert backend.pedal.log == [("pc", number)]


@pytest.mark.parametrize("number", [128, -1, 300, 2**31])
def test_program_change_outside_0_127_is_rejected_and_nothing_is_sent(number):
    device, backend = open_device()
    with pytest.raises(Gx100Error, match="0-127"):
        device.program_change(number)
    assert backend.pedal.log == []


@pytest.mark.parametrize("number", ["5", 5.0, None, True])
def test_program_change_wants_a_real_integer(number):
    device, backend = open_device()
    with pytest.raises(Gx100Error):
        device.program_change(number)
    assert backend.pedal.log == []


@pytest.mark.parametrize("patch_id", ["U33-1", "P01-1", "nonsense", ""])
def test_select_patch_refuses_what_a_program_change_cannot_reach(patch_id):
    device, backend = open_device()
    with pytest.raises(Gx100Error):
        device.select_patch(patch_id)
    assert backend.pedal.log == []  # in particular: no Bank Select to "reach" it


def test_the_link_seam_has_no_control_change_to_send():
    for name in dir(gx100.PedalLink):
        assert "control" not in name and name != "cc" and "bank" not in name.lower()


# ── sync_patches: slow, explicit, always restores ──────────────────────────────


def run_sync(device, progress=None):
    seen: list[tuple[int, int]] = []

    def record(done, total):
        seen.append((done, total))
        if progress:
            progress(done, total)

    return device.sync_patches(record), seen


def test_full_sync_reads_128_memories_and_reports_progress():
    device, backend = open_device(FakePedal(current=42))
    patches, seen = run_sync(device)
    assert len(patches) == 128
    assert patches[0].model_dump() == {"id": "U01-1", "name": "PATCH 0", "index": 0}
    assert patches[127].model_dump() == {"id": "U32-4", "name": "PATCH 127", "index": 127}
    assert seen[0] == (1, 128) and seen[-1] == (128, 128) and len(seen) == 128


def test_a_full_sync_never_emits_cc0_or_cc32_or_any_control_change():
    device, backend = open_device(FakePedal(current=42))
    run_sync(device)
    kinds = {entry[0] for entry in backend.pedal.log}
    assert kinds <= {"write", "read_number", "read_name"}  # sysex only; not even a PC
    assert not any(entry[0] in ("cc", "control_change") for entry in backend.pedal.log)
    # every loaded memory is within what a patch number can address
    assert all(0 <= e[1] <= 299 for e in backend.pedal.log if e[0] == "write")


def test_sync_restores_the_patch_it_started_on():
    pedal = FakePedal(current=42)
    device, _ = open_device(pedal)
    run_sync(device)
    assert pedal.current == 42
    last_write = [e for e in pedal.log if e[0] == "write"][-1]
    assert last_write == ("write", 42)


def test_sync_restores_even_when_the_start_patch_is_outside_the_pc_range():
    pedal = FakePedal(current=150)  # a patch only SysEx can reach
    device, _ = open_device(pedal)
    run_sync(device)
    assert pedal.current == 150


def test_sync_restores_the_start_patch_when_a_read_fails_midway():
    pedal = FakePedal(current=42, fail_at=40)
    device, _ = open_device(pedal)
    with pytest.raises(RuntimeError, match="did not answer"):
        run_sync(device)
    assert pedal.current == 42
    assert ("write", 42) in pedal.log[-6:]


def test_a_failed_restore_after_a_failed_read_does_not_mask_the_read_error():
    pedal = FakePedal(current=42, fail_at=10, fail_restore=True)
    device, _ = open_device(pedal)
    with pytest.raises(RuntimeError, match="did not answer"):
        run_sync(device)


def test_a_failed_restore_after_a_good_sync_is_an_error_the_person_must_see():
    pedal = FakePedal(current=42, fail_restore=True)
    device, _ = open_device(pedal)
    with pytest.raises(RuntimeError, match="refused"):
        run_sync(device)


def test_sync_waits_for_the_edit_buffer_to_settle_before_trusting_a_name():
    pedal = FakePedal(current=7, lag=2)  # the first two reads after a load are the OLD name
    device, _ = open_device(pedal, settle_s=0.5)
    patches, _ = run_sync(device)
    assert [p.name for p in patches] == [f"PATCH {i}" for i in range(128)]


def test_sync_that_never_settles_fails_loudly_and_still_restores():
    class Flapping(FakePedal):
        n = 0

        def read_patch_name(self):
            self.n += 1
            self.log.append(("read_name",))
            return f"X{self.n}"

    pedal = Flapping(current=3)
    device, _ = open_device(pedal)
    with pytest.raises(Gx100Error, match="did not settle"):
        run_sync(device)
    assert pedal.current == 3


def test_select_patch_during_a_sync_is_refused_and_sends_nothing():
    pedal = FakePedal(current=42)
    device, _ = open_device(pedal)
    attempts = []

    def try_select(done, total):
        if done == 3:
            try:
                device.select_patch("U01-2")
            except Gx100Error as exc:
                attempts.append(str(exc))

    run_sync(device, try_select)
    assert attempts and "sync" in attempts[0]
    assert not any(e[0] == "pc" for e in pedal.log)


# ── the local cache: list_patches never touches hardware ───────────────────────


class Untouchable(FakePedal):
    def __getattribute__(self, name):
        if name in ("program_change", "write_patch_number", "read_patch_number",
                    "read_patch_name"):
            raise AssertionError(f"list_patches touched the hardware: {name}")
        return super().__getattribute__(name)


def test_list_patches_with_no_cache_is_empty_and_never_calls_the_link():
    device, _ = open_device(Untouchable())
    assert device.list_patches() == []


def test_list_patches_reads_the_cache_a_sync_wrote_and_never_calls_the_link():
    device, backend = open_device(FakePedal(current=1))
    run_sync(device)
    calls_after_sync = list(backend.pedal.log)
    patches = device.list_patches()
    assert [p.id for p in patches][:2] == ["U01-1", "U01-2"] and len(patches) == 128
    assert backend.pedal.log == calls_after_sync  # list_patches added nothing
    assert (paths.config_dir() / "gx100-patches.json").exists()


def test_list_patches_survives_a_restart_because_the_cache_is_on_disk():
    device, _ = open_device(FakePedal(current=1))
    run_sync(device)
    fresh, backend = open_device(Untouchable())
    assert len(fresh.list_patches()) == 128


def test_a_failed_sync_leaves_the_previous_cache_alone():
    device, _ = open_device(FakePedal(current=1))
    run_sync(device)
    before = (paths.config_dir() / "gx100-patches.json").read_text(encoding="utf-8")
    broken, _ = open_device(FakePedal(current=1, fail_at=20))
    with pytest.raises(RuntimeError):
        run_sync(broken)
    assert (paths.config_dir() / "gx100-patches.json").read_text(encoding="utf-8") == before


def test_a_corrupt_cache_reads_as_empty_not_as_a_crash():
    device, _ = open_device(Untouchable())
    paths.config_dir().mkdir(parents=True, exist_ok=True)
    (paths.config_dir() / "gx100-patches.json").write_text("{not json", encoding="utf-8")
    assert device.list_patches() == []
    (paths.config_dir() / "gx100-patches.json").write_text(
        json.dumps({"patches": [{"id": "U01-1", "name": "A", "index": 0}, {"bad": 1}]}),
        encoding="utf-8",
    )
    assert [p.id for p in device.list_patches()] == ["U01-1"]


# ── footswitch input and lifecycle ─────────────────────────────────────────────


def test_pedal_input_is_emitted_raw_never_as_an_action():
    events: list[InputEvent] = []
    device, backend = open_device(emit=events.append)
    backend.on_input("cc", 0, 80, 127)
    backend.on_input("pc", 2, 9, 0)
    backend.on_input("note", 0, 60, 100)
    assert [(e.kind, e.channel, e.number, e.value) for e in events] == [
        ("cc", 0, 80, 127), ("pc", 2, 9, 0), ("note", 0, 60, 100)
    ]
    assert all(e.device_id == "gx100" for e in events)
    assert events[0].at_ms <= events[1].at_ms


def test_close_releases_the_link_and_is_safe_twice():
    device, backend = open_device()
    device.close()
    device.close()
    assert backend.pedal.closed
    with pytest.raises(Gx100Error, match="closed"):
        device.select_patch("U01-1")


def test_open_unknown_device_is_an_error():
    driver, _ = make()
    driver.discover()
    with pytest.raises(Gx100Error):
        driver.open("nope", lambda e: None)


# ── through the agent: driver_error mapping and the local key ──────────────────


async def started(driver):
    devices = Devices([driver], Timeouts())
    devices.open_all()
    conn = FakeConn()
    task = asyncio.create_task(Session(devices, heartbeat_s=60).run(conn))
    await conn.handshake()
    return conn, task


async def stop(conn, task):
    conn.server_close(1000)
    with pytest.raises(Closed):
        await asyncio.wait_for(task, 2)


def request(kind, **extra):
    return {"type": kind, "req_id": "r1", "device_id": "gx100", **extra}


def test_hardware_failures_come_back_as_driver_error():
    async def go():
        driver, backend = make(FakePedal(current=9, fail_at=2))
        conn, task = await started(driver)
        conn.server_send(request("sync_patches"))
        frames = []
        while True:
            frame = await conn.server_recv()
            frames.append(frame)
            if frame["type"] == "result":
                break
        result = frames[-1]
        assert result["ok"] is False and result["error"]["code"] == "driver_error"
        assert "did not answer" in result["error"]["message"]
        assert backend.pedal.current == 9  # restored even though the agent saw an error
        await stop(conn, task)

    asyncio.run(go())


def test_unreachable_patch_is_driver_error_and_sends_nothing_with_the_key_on():
    async def go():
        config.set_pc_allowed("gx100", True)
        driver, backend = make()
        conn, task = await started(driver)
        conn.server_send(request("select_patch", patch_id="U33-1"))
        result = await conn.server_recv()
        assert result["ok"] is False and result["error"]["code"] == "driver_error"
        assert backend.pedal.log == []
        conn.server_send(request("select_patch", patch_id="U02-1"))
        result = await conn.server_recv()
        assert result["ok"] is True
        assert backend.pedal.log == [("pc", 4)]
        await stop(conn, task)

    asyncio.run(go())


def test_local_key_off_means_the_driver_is_never_asked_to_send():
    async def go():
        driver, backend = make()
        conn, task = await started(driver)
        conn.server_send(request("select_patch", patch_id="U01-1"))
        result = await conn.server_recv()
        assert result["error"]["code"] == "pc_disabled_locally"
        assert backend.pedal.log == []
        await stop(conn, task)

    asyncio.run(go())


def test_list_patches_over_the_wire_never_touches_the_pedal():
    async def go():
        driver, backend = make(Untouchable())
        conn, task = await started(driver)
        conn.server_send(request("list_patches"))
        result = await conn.server_recv()
        assert result["ok"] is True and result["data"] == {"patches": []}
        await stop(conn, task)

    asyncio.run(go())


# ── the extras: lazy imports and the entry point ───────────────────────────────


def test_the_driver_works_with_mido_and_gx100lab_unimportable():
    """Proved in a subprocess with both made unimportable, so it holds in a full env too."""
    import subprocess
    import sys
    import textwrap

    code = textwrap.dedent(
        """
        import sys
        for name in ("mido", "rtmidi", "gx100lab"):
            sys.modules[name] = None
        from practice_agent.drivers import gx100
        from practice_agent.drivers.gx100 import Gx100Driver, Gx100Error

        class Pedal:
            def program_change(self, n): pass
            def close(self): pass

        class Backend:
            def port_names(self): return ["GX-100"], ["GX-100"]
            def open_link(self, i, o, cb): return Pedal()

        driver = Gx100Driver(Backend())
        (info,) = driver.discover()
        device = driver.open(info.device_id, lambda e: None)
        device.select_patch("U01-2")
        try:
            gx100.MidoBackend().port_names()
        except Gx100Error as exc:
            assert "uv pip install" in str(exc)
        else:
            raise SystemExit("expected an install hint")
        print("ok")
        """
    )
    result = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert "ok" in result.stdout


def test_missing_extra_is_an_install_hint_naming_uv_not_an_import_error(monkeypatch):
    import builtins

    real_import = builtins.__import__

    def blocked(name, *args, **kwargs):
        if name.split(".")[0] in ("mido", "gx100lab"):
            raise ImportError(f"No module named {name!r}", name=name)
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", blocked)
    with pytest.raises(Gx100Error) as info:
        gx100.MidoBackend().port_names()
    text = str(info.value)
    assert "uv pip install" in text and "[gx100]" in text
    with pytest.raises(Gx100Error, match="uv pip install"):
        gx100.load()


def test_load_returns_a_driver_when_the_extras_are_present(monkeypatch):
    monkeypatch.setattr(gx100, "_extras_missing", lambda: None)
    assert isinstance(gx100.load(), Gx100Driver)


# ── the real backend, over an in-memory "unit" (skipped without the extra) ──────


class FakeUnit:
    """Stands in for mido's ports: remembers what was sent, answers RQ1s the way the pedal does."""

    def __init__(self, mido, sysex, current=42):
        self.mido, self.sysex, self.current = mido, sysex, current
        self.sent: list = []
        self.callback = None
        self.closed = []

    # output port
    def send(self, msg):
        self.sent.append(msg)
        if msg.type != "sysex":
            return
        raw = bytes([0xF0, *msg.data, 0xF7])
        address = self.sysex.requested_address(raw)
        if address is not None:  # an RQ1
            if address == self.sysex.SYSTEM:
                data = bytes((self.current >> s) & 0x0F for s in (12, 8, 4, 0))
            else:
                data = f"PATCH {self.current}".ljust(16).encode("ascii")
            reply = self.sysex.dt1(address, data)
            self.callback(self.mido.Message("sysex", data=list(reply[1:-1])))
            return
        parsed = self.sysex.parse_dt1(raw)
        if parsed and parsed[0] == self.sysex.SYSTEM:
            shifts = (12, 8, 4, 0)
            self.current = sum((b & 0x0F) << s for b, s in zip(parsed[1], shifts, strict=True))

    def close(self):
        self.closed.append(True)


def test_real_backend_full_sync_over_a_fake_mido_unit_emits_no_control_change(monkeypatch):
    mido = pytest.importorskip("mido")
    pytest.importorskip("gx100lab")
    from gx100lab.device import sysex

    unit = FakeUnit(mido, sysex, current=42)
    monkeypatch.setattr(mido, "get_input_names", lambda: ["GX-100 DAW CTRL", "GX-100"])
    monkeypatch.setattr(mido, "get_output_names", lambda: ["GX-100 DAW CTRL", "GX-100"])
    opened = {}

    def open_input(name, callback=None):
        opened["in"] = name
        unit.callback = callback
        return unit

    def open_output(name):
        opened["out"] = name
        return unit

    monkeypatch.setattr(mido, "open_input", open_input)
    monkeypatch.setattr(mido, "open_output", open_output)

    clock = Clock()
    driver = Gx100Driver(gx100.MidoBackend(), settle_s=0.0, clock=clock, sleep=clock.sleep)
    (info,) = driver.discover()
    events: list[InputEvent] = []
    device = driver.open(info.device_id, events.append)
    assert opened == {"in": "GX-100", "out": "GX-100"}

    patches = device.sync_patches(lambda d, t: None)
    assert len(patches) == 128 and patches[5].name == "PATCH 5"
    assert unit.current == 42  # restored
    assert {m.type for m in unit.sent} <= {"sysex", "program_change"}
    assert not any(m.type == "control_change" for m in unit.sent)

    unit.sent.clear()
    device.select_patch("U01-2")
    assert [(m.type, m.program) for m in unit.sent] == [("program_change", 1)]

    # raw footswitch input arrives through the same callback that carries SysEx replies
    unit.callback(mido.Message("control_change", channel=0, control=80, value=127))
    assert [(e.kind, e.number, e.value) for e in events] == [("cc", 80, 127)]
    device.close()
    assert unit.closed
