"""The one test that uses a real websocket: `websockets.serve` on the loopback interface,
in-process, to prove the production transport adapter (bearer header, close codes) works."""

from __future__ import annotations

import asyncio
import json

from practice_agent.drivers.fake import FakeDriver
from practice_agent.handler import Devices
from practice_agent.session import Stop, run_forever
from practice_agent.transport import websocket_connector
from websockets.asyncio.server import serve


def test_real_socket_hello_welcome_devices_then_close_4001():
    seen = {}

    async def server_handler(ws):
        seen["auth"] = ws.request.headers.get("Authorization")
        seen["hello"] = json.loads(await ws.recv())
        await ws.send(json.dumps({"type": "welcome", "session_id": "s", "display_name": "A"}))
        seen["devices"] = json.loads(await ws.recv())
        await ws.close(4001, "update the agent")

    async def go():
        async with serve(server_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            devices = Devices([FakeDriver()])
            devices.open_all()
            return await run_forever(devices, f"ws://127.0.0.1:{port}/api/v1/agent", "tok",
                                     websocket_connector, log=lambda m: None)

    assert asyncio.run(go()) is Stop.UPDATE_AGENT
    assert seen["auth"] == "Bearer tok"
    assert seen["hello"]["type"] == "hello" and seen["hello"]["protocol"] == 1
    assert seen["devices"]["devices"][0]["device_id"] == "fake-1"
