"""The Device handler: dispatch, the local Program Change key, error codes, raw input."""

from __future__ import annotations

import asyncio

import pytest
from agent_helpers import FakeConn
from practice_agent import config
from practice_agent.drivers.fake import FakeDriver
from practice_agent.handler import Devices, Timeouts
from practice_agent.session import Session
from practice_agent.transport import Closed


async def started(driver=None, timeouts=None):
    """An agent session against an in-memory server; returns (conn, driver, task, handshake)."""
    driver = driver or FakeDriver()
    devices = Devices([driver], timeouts or Timeouts())
    devices.open_all()
    conn = FakeConn()
    task = asyncio.create_task(Session(devices, heartbeat_s=60).run(conn))
    shake = await conn.handshake()
    return conn, driver, task, shake


async def stop(conn, task):
    conn.server_close(1000)
    with pytest.raises(Closed):
        await asyncio.wait_for(task, 2)


def req(kind, req_id="r1", **extra):
    return {"type": kind, "req_id": req_id, "device_id": "fake-1", **extra}


def test_select_patch_with_local_toggle_off_never_reaches_the_driver():
    async def go():
        conn, driver, task, _ = await started()
        conn.server_send(req("select_patch", patch_id="U01-1"))
        res = await conn.server_recv()
        assert res["type"] == "result" and res["req_id"] == "r1" and res["ok"] is False
        assert res["error"]["code"] == "pc_disabled_locally"
        assert driver.calls == []  # NEVER called
        await stop(conn, task)

    asyncio.run(go())


def test_toggle_defaults_off_and_is_reported_in_devices():
    async def go():
        conn, _, task, (hello, devices) = await started()
        assert devices["devices"][0]["pc_allowed_locally"] is False
        assert devices["devices"][0]["capabilities"] == ["footswitch", "patches"] or set(
            devices["devices"][0]["capabilities"]) == {"patches", "footswitch"}
        assert hello["protocol"] == 1 and hello["drivers"] == [{"name": "fake", "version": "0.0.1"}]
        await stop(conn, task)

    asyncio.run(go())


def test_select_patch_with_toggle_on_reaches_the_driver_and_is_reported():
    config.set_pc_allowed("fake", True)

    async def go():
        conn, driver, task, (_, devices) = await started()
        assert devices["devices"][0]["pc_allowed_locally"] is True
        conn.server_send(req("select_patch", patch_id="U01-2"))
        res = await conn.server_recv()
        assert res["ok"] is True and res["req_id"] == "r1"
        assert driver.calls == [("select_patch", "U01-2")]
        await stop(conn, task)

    asyncio.run(go())


def test_toggle_is_read_at_request_time_so_off_takes_effect_without_restart():
    config.set_pc_allowed("fake", True)

    async def go():
        conn, driver, task, _ = await started()
        config.set_pc_allowed("fake", False)
        conn.server_send(req("select_patch", patch_id="U01-1"))
        assert (await conn.server_recv())["error"]["code"] == "pc_disabled_locally"
        assert driver.calls == []
        await stop(conn, task)

    asyncio.run(go())


def test_list_patches_returns_patches_and_touches_only_list():
    async def go():
        conn, driver, task, _ = await started()
        conn.server_send(req("list_patches"))
        res = await conn.server_recv()
        assert res["ok"] and [p["id"] for p in res["data"]["patches"]] == ["U01-1", "U01-2"]
        assert driver.calls == [("list_patches",)]
        await stop(conn, task)

    asyncio.run(go())


def test_sync_streams_progress_then_exactly_one_result():
    async def go():
        conn, _, task, _ = await started()
        conn.server_send(req("sync_patches", req_id="sync-1"))
        frames = [await conn.server_recv() for _ in range(3)]
        assert [(f["type"], f.get("done"), f.get("total")) for f in frames[:2]] == [
            ("progress", 1, 2), ("progress", 2, 2)]
        assert frames[2]["type"] == "result" and frames[2]["req_id"] == "sync-1"
        assert all(f["req_id"] == "sync-1" for f in frames)
        with pytest.raises(TimeoutError):  # no second result
            await conn.server_recv(timeout=0.1)
        await stop(conn, task)

    asyncio.run(go())


def test_unknown_device_is_no_device():
    async def go():
        conn, driver, task, _ = await started()
        conn.server_send({**req("list_patches"), "device_id": "nope"})
        res = await conn.server_recv()
        assert res["error"]["code"] == "no_device" and driver.calls == []
        await stop(conn, task)

    asyncio.run(go())


def test_driver_exception_is_driver_error():
    async def go():
        driver = FakeDriver()
        driver.fail_with = RuntimeError("port busy")
        conn, _, task, _ = await started(driver)
        conn.server_send(req("list_patches"))
        res = await conn.server_recv()
        assert res["error"] == {"code": "driver_error", "message": "port busy"}
        await stop(conn, task)

    asyncio.run(go())


def test_slow_driver_is_timeout():
    async def go():
        driver = FakeDriver()
        driver.delay_s = 0.4
        conn, _, task, _ = await started(driver, Timeouts(list_patches=0.05))
        conn.server_send(req("list_patches"))
        res = await conn.server_recv()
        assert res["error"]["code"] == "timeout"
        await stop(conn, task)

    asyncio.run(go())


def test_input_events_are_forwarded_raw_never_mapped():
    async def go():
        conn, driver, task, _ = await started()
        driver.inject(kind="cc", channel=3, number=80, value=127, at_ms=42)
        driver.inject(kind="pc", channel=0, number=5, value=0, at_ms=43)
        a, b = await conn.server_recv(), await conn.server_recv()
        assert a == {"type": "input", "device_id": "fake-1", "kind": "cc", "channel": 3,
                     "number": 80, "value": 127, "at_ms": 42}
        assert b["kind"] == "pc" and b["number"] == 5
        assert set(a) == {"type", "device_id", "kind", "channel", "number", "value", "at_ms"}
        assert driver.calls == []  # an input press never causes a driver call
        await stop(conn, task)

    asyncio.run(go())


def test_input_from_another_thread_is_forwarded():
    async def go():
        conn, driver, task, _ = await started()
        await asyncio.to_thread(driver.inject, "cc", 0, 81, 127, 1)
        assert (await conn.server_recv())["number"] == 81
        await stop(conn, task)

    asyncio.run(go())


def test_heartbeat_ping_and_pong_reply():
    async def go():
        driver = FakeDriver()
        devices = Devices([driver])
        devices.open_all()
        conn = FakeConn()
        task = asyncio.create_task(Session(devices, heartbeat_s=0.02).run(conn))
        await conn.handshake()
        assert (await conn.server_recv()) == {"type": "ping"}
        conn.server_send({"type": "ping"})
        seen = [await conn.server_recv() for _ in range(2)]
        assert {"type": "pong"} in seen
        await stop(conn, task)

    asyncio.run(go())


def test_garbage_frame_does_not_kill_the_link():
    async def go():
        conn, _, task, _ = await started()
        conn._to_agent.put_nowait("not json")
        conn.server_send({"type": "bogus"})
        conn.server_send(req("list_patches"))
        assert (await conn.server_recv())["type"] == "result"
        await stop(conn, task)

    asyncio.run(go())
