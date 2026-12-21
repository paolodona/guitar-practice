"""Reconnect, backoff, and the close codes."""

from __future__ import annotations

import asyncio
import random

from agent_helpers import scripted_connector
from practice_agent.drivers.fake import FakeDriver
from practice_agent.handler import Devices
from practice_agent.session import BACKOFF_MAX_S, Stop, backoff_delay, run_forever
from practice_agent.transport import Refused

URL = "wss://example.test/api/v1/agent"


def drive(connector, **kw):
    devices = Devices([FakeDriver()])
    sleeps: list[float] = []

    async def sleep(s):
        sleeps.append(s)

    kw.setdefault("rand", lambda lo, hi: hi)  # deterministic: the ceiling of each window

    async def go():
        devices.open_all()
        return await run_forever(devices, URL, "tok-secret", connector, sleep=sleep,
                                 log=lambda m: None, **kw)

    return asyncio.run(go()), sleeps


def test_backoff_sequence_is_jittered_within_bounds_and_capped():
    ceilings = [min(60, 2**n) for n in range(12)]
    low = [backoff_delay(n, lambda a, b: a) for n in range(12)]
    high = [backoff_delay(n, lambda a, b: b) for n in range(12)]
    assert high == [1, 2, 4, 8, 16, 32, 60, 60, 60, 60, 60, 60]
    assert low == [max(1, c / 2) for c in ceilings]
    rng = random.Random(7)
    for n in range(40):
        d = backoff_delay(n, rng.uniform)
        assert 1.0 <= d <= BACKOFF_MAX_S
        assert d >= max(1.0, min(60, 2**n) / 2) and d <= min(60, 2**n)


def test_failed_connects_back_off_with_injected_sleep_and_random():
    connector = scripted_connector(OSError("down"))
    stop, sleeps = drive(connector, max_connects=8)
    assert stop is None
    assert len(connector.connects) == 8
    assert sleeps == [1, 2, 4, 8, 16, 32, 60, 60]
    _, low = drive(scripted_connector(OSError("down")), max_connects=8, rand=lambda lo, hi: lo)
    assert low == [1, 1, 2, 4, 8, 16, 30, 30]
    _, real = drive(scripted_connector(OSError("down")), max_connects=12, rand=random.uniform)
    assert all(1 <= s <= 60 for s in real) and real[-1] >= 30


def test_bearer_header_is_sent():
    connector = scripted_connector(OSError("down"))
    drive(connector, max_connects=1)
    assert connector.connects[0]["headers"] == {"Authorization": "Bearer tok-secret"}
    assert connector.connects[0]["url"] == URL


def _welcome_then(code):
    async def script(conn):
        await conn.handshake()
        conn.server_close(code)
    return script


def test_4001_stops_without_retry():
    connector = scripted_connector(_welcome_then(4001))
    stop, sleeps = drive(connector)
    assert stop is Stop.UPDATE_AGENT and len(connector.connects) == 1 and sleeps == []


def test_4001_before_welcome_also_stops():
    async def script(conn):
        await conn.server_recv()
        conn.server_close(4001)

    stop, sleeps = drive(scripted_connector(script))
    assert stop is Stop.UPDATE_AGENT and sleeps == []


def test_4003_revoked_stops_without_retry():
    connector = scripted_connector(_welcome_then(4003))
    stop, sleeps = drive(connector)
    assert stop is Stop.REVOKED and len(connector.connects) == 1 and sleeps == []


def test_4009_reconnects():
    connector = scripted_connector(_welcome_then(4009), _welcome_then(4003))
    stop, sleeps = drive(connector)
    assert stop is Stop.REVOKED and len(connector.connects) == 2 and len(sleeps) == 1


def test_backoff_resets_after_a_welcome():
    scripts = [OSError("x"), OSError("x"), _welcome_then(1006), OSError("x")]
    connector = scripted_connector(*scripts)
    _, sleeps = drive(connector, max_connects=4)
    # two failures climb to 2 s; a welcomed connection resets, so the next wait restarts at 1 s
    assert sleeps == [1, 2, 1, 2]


def test_handshake_refused_401_stops_other_statuses_retry():
    stop, sleeps = drive(scripted_connector(Refused(403)))
    assert stop is Stop.REFUSED and sleeps == []
    stop, sleeps = drive(scripted_connector(Refused(502)), max_connects=2)
    assert stop is None and len(sleeps) == 2
