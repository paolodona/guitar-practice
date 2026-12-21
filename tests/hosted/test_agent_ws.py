"""The device agent's socket and the relay to browsers (docs/09 task 5.2), with a fake agent
over Starlette's TestClient WebSocket. No sleeps: every wait is a blocking `receive_json`,
and ordering is established with ping/pong (a socket handles its frames one at a time)."""

from __future__ import annotations

import contextlib

import pytest
from sqlmodel import Session, select
from starlette.websockets import WebSocketDisconnect

from woodshed.hosted import live
from woodshed.hosted.auth.google import iso, utcnow
from woodshed.hosted.db import models

AGENT_WS = "/api/v1/agent"
LIVE_WS = "/api/v1/live"
ORIGIN = {"Origin": "https://practice.test"}
HELLO = {"type": "hello", "protocol": 1, "agent_version": "0.1.0", "os": "win32", "drivers": []}
PEDAL = {
    "device_id": "gx100-1",
    "driver": "gx100",
    "name": "GX-100",
    "capabilities": ["patches", "footswitch"],
    "pc_allowed_locally": True,
}
PRESS = {"type": "input", "device_id": "gx100-1", "kind": "cc", "channel": 0, "number": 80,
         "value": 127, "at_ms": 5}


@pytest.fixture(autouse=True)
def fast_recheck(monkeypatch):
    monkeypatch.setattr(live.hub, "recheck_s", 0.3)


@pytest.fixture
def world(engine, make_client, login):
    clients, ids, tokens = {}, {}, {}
    for name in ("ada", "bea"):
        c = make_client()
        ids[name], _ = login(c, f"{name}@example.com")
        _, tokens[name] = login(make_client(), f"{name}@example.com", kind="agent")
        clients[name] = c
    return {"c": clients, "ids": ids, "tok": tokens, "make": make_client, "engine": engine}


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def ping_pong(ws) -> None:
    """Everything the server sent this socket before now has been received."""
    ws.send_json({"type": "ping"})
    assert ws.receive_json() == {"type": "pong"}


@contextlib.contextmanager
def agent(w, who="ada", devices=(PEDAL,)):
    """A fake agent: hello, welcome, devices, and synced (the server has registered them)."""
    with w["make"]().websocket_connect(AGENT_WS, headers=bearer(w["tok"][who])) as ws:
        ws.send_json(HELLO)
        assert ws.receive_json()["type"] == "welcome"
        if devices:
            ws.send_json({"type": "devices", "devices": list(devices)})
        ping_pong(ws)
        yield ws


@contextlib.contextmanager
def browser(w, who="ada"):
    with w["c"][who].websocket_connect(LIVE_WS, headers=ORIGIN) as ws:
        first = ws.receive_json()
        assert first["type"] == "agent"
        ws.first = first
        yield ws


def device_row_id(engine, user_id: str) -> str:
    with Session(engine) as db:
        row = db.exec(
            select(models.AgentDevice)
            .join(models.AuthSession, models.AuthSession.id == models.AgentDevice.session_id)
            .where(models.AuthSession.user_id == user_id)
        ).one()
        return row.id


def enable_pc(w, who="ada", on=True):
    rid = device_row_id(w["engine"], w["ids"][who])
    r = w["c"][who].patch(
        f"/api/v1/me/devices/{rid}", json={"send_program_changes": on}, headers=ORIGIN
    )
    assert r.status_code == 200, r.text
    return rid


# hello / welcome / devices ---------------------------------------------------------------


def test_welcome_names_the_session_and_user(world) -> None:
    w = world
    with w["make"]().websocket_connect(AGENT_WS, headers=bearer(w["tok"]["ada"])) as ws:
        ws.send_json(HELLO)
        welcome = ws.receive_json()
    assert welcome["type"] == "welcome"
    assert welcome["display_name"] == "ada@example.com"
    with Session(w["engine"]) as db:
        assert db.get(models.AuthSession, welcome["session_id"]).kind == "agent"


def test_protocol_mismatch_closes_4001(world) -> None:
    w = world
    for protocol in (0, 2):
        with w["make"]().websocket_connect(AGENT_WS, headers=bearer(w["tok"]["ada"])) as ws:
            ws.send_json({**HELLO, "protocol": protocol})
            with pytest.raises(WebSocketDisconnect) as exc:
                ws.receive_json()
        assert exc.value.code == 4001


def test_a_first_frame_that_is_not_hello_closes_4002(world) -> None:
    w = world
    with w["make"]().websocket_connect(AGENT_WS, headers=bearer(w["tok"]["ada"])) as ws:
        ws.send_json({"type": "devices", "devices": []})
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_json()
    assert exc.value.code == 4002


def test_devices_are_upserted_and_a_reconnect_keeps_the_toggle(world) -> None:
    w = world
    with agent(w):
        pass
    with Session(w["engine"]) as db:
        row = db.exec(select(models.AgentDevice)).one()
    assert (row.driver, row.device_id, row.name, row.send_program_changes) == (
        "gx100", "gx100-1", "GX-100", 0
    )
    enable_pc(w)
    with agent(w, devices=({**PEDAL, "name": "GX-100 renamed"},)):
        pass
    with Session(w["engine"]) as db:
        row = db.exec(select(models.AgentDevice)).one()  # still ONE row
    assert row.name == "GX-100 renamed"
    assert row.send_program_changes == 1  # the toggle survives a reconnect


def test_heartbeat_both_ways(world, monkeypatch) -> None:
    w = world
    monkeypatch.setattr(live.hub, "ping_s", 0.0)
    with agent(w, devices=()) as ws:
        # the first frame from the server may be a ping, or the pong of ping_pong: either way
        # the server pings on its own
        seen = {ws.receive_json()["type"] for _ in range(2)}
        assert "ping" in seen


# browsers see the agent --------------------------------------------------------------------


def test_browser_is_told_there_is_no_agent_then_that_one_came_and_went(world) -> None:
    w = world
    with browser(w) as b:
        assert b.first == {"type": "agent", "online": False, "devices": []}
        with agent(w) as a:
            online_empty = b.receive_json()
            assert online_empty["online"] is True and online_empty["devices"] == []
            with_device = b.receive_json()
            (dev,) = with_device["devices"]
            assert dev["device_id"] == "gx100-1" and dev["driver"] == "gx100"
            assert dev["send_program_changes"] is False  # the server key defaults OFF
            assert dev["pc_allowed_locally"] is True and dev["id"]
            assert sorted(dev["capabilities"]) == ["footswitch", "patches"]
            ping_pong(a)
        assert b.receive_json() == {"type": "agent", "online": False, "devices": []}


def test_browser_connecting_late_sees_the_current_devices(world) -> None:
    w = world
    with agent(w):
        with browser(w) as b:
            assert b.first["online"] is True
            assert b.first["devices"][0]["send_program_changes"] is False


def test_toggling_tells_every_socket_of_the_user(world) -> None:
    w = world
    with agent(w):
        with browser(w) as one, browser(w) as two:
            enable_pc(w)
            for ws in (one, two):
                assert ws.receive_json()["devices"][0]["send_program_changes"] is True


# input: only the claiming socket ---------------------------------------------------------


def test_input_reaches_only_the_last_claiming_socket(world) -> None:
    w = world
    with agent(w) as a, browser(w) as one, browser(w) as two:
        one.send_json({"type": "claim_input"})
        ping_pong(one)
        a.send_json(PRESS)
        assert one.receive_json() == PRESS
        ping_pong(two)  # nothing was queued ahead of the pong

        two.send_json({"type": "claim_input"})  # the last claimer wins
        ping_pong(two)
        a.send_json({**PRESS, "value": 0})
        assert two.receive_json()["value"] == 0
        ping_pong(one)


def test_input_with_no_claimant_is_dropped(world) -> None:
    w = world
    with agent(w) as a, browser(w) as b:
        a.send_json(PRESS)
        ping_pong(a)
        ping_pong(b)  # no input frame ahead of the pong


def test_a_closed_claimant_is_forgotten(world) -> None:
    w = world
    with agent(w) as a:
        with browser(w) as one:
            one.send_json({"type": "claim_input"})
            ping_pong(one)
        with browser(w) as two:  # never claimed
            a.send_json(PRESS)
            ping_pong(a)
            ping_pong(two)


def test_patch_current_goes_to_all_of_the_users_sockets(world) -> None:
    w = world
    msg = {"type": "patch_current", "device_id": "gx100-1", "patch_id": "U01-1"}
    with agent(w) as a, browser(w) as one, browser(w) as two:
        a.send_json(msg)
        assert one.receive_json() == msg
        assert two.receive_json() == msg


def test_another_users_sockets_receive_nothing(world) -> None:
    w = world
    with agent(w) as a, browser(w, "ada") as ada, browser(w, "bea") as bea:
        assert bea.first == {"type": "agent", "online": False, "devices": []}
        bea.send_json({"type": "claim_input"})
        ping_pong(bea)
        ada.send_json({"type": "claim_input"})
        ping_pong(ada)
        a.send_json(PRESS)
        a.send_json({"type": "patch_current", "device_id": "gx100-1", "patch_id": "x"})
        assert ada.receive_json()["type"] == "input"
        assert ada.receive_json()["type"] == "patch_current"
        ping_pong(bea)  # bea's queue held nothing from ada's agent


def test_a_stranger_cannot_command_someone_elses_agent(world) -> None:
    w = world
    with agent(w) as a, browser(w, "bea") as bea:
        enable_pc(w, "ada")
        bea.send_json({"type": "agent_cmd", "req_id": "x", "device_id": "gx100-1",
                       "op": "select_patch", "args": {"patch_id": "U01-1"}})
        res = bea.receive_json()
        assert res["type"] == "agent_result" and res["error"]["code"] == "agent_offline"
        ping_pong(a)  # nothing reached ada's agent: the next frame is the pong


# commands ----------------------------------------------------------------------------------


def cmd(op, req_id="b1", **args):
    return {"type": "agent_cmd", "req_id": req_id, "device_id": "gx100-1", "op": op, "args": args}


def test_select_patch_is_refused_by_the_server_when_the_toggle_is_off(world) -> None:
    w = world
    with agent(w) as a, browser(w) as b:
        b.send_json(cmd("select_patch", patch_id="U01-1"))
        res = b.receive_json()
        assert res == {"type": "agent_result", "req_id": "b1", "ok": False,
                       "error": {"code": "pc_disabled", "message": res["error"]["message"]}}
        # it never reached the agent: the very next frame it gets is the list_patches below
        b.send_json(cmd("list_patches", req_id="b2"))
        ping_pong(b)
        got = a.receive_json()
        assert got["type"] == "list_patches"


def test_select_patch_is_relayed_when_the_toggle_is_on(world) -> None:
    w = world
    with agent(w) as a, browser(w) as b:
        enable_pc(w)
        assert b.receive_json()["type"] == "agent"
        b.send_json(cmd("select_patch", patch_id="U01-1"))
        got = a.receive_json()
        assert got["type"] == "select_patch"
        assert (got["device_id"], got["patch_id"]) == ("gx100-1", "U01-1")
        a.send_json({"type": "result", "req_id": got["req_id"], "ok": True})
        assert b.receive_json() == {"type": "agent_result", "req_id": "b1", "ok": True}


def test_turning_the_toggle_back_off_refuses_again(world) -> None:
    w = world
    with agent(w), browser(w) as b:
        enable_pc(w)
        enable_pc(w, on=False)
        b.receive_json(), b.receive_json()
        b.send_json(cmd("select_patch", patch_id="U01-1"))
        assert b.receive_json()["error"]["code"] == "pc_disabled"


def test_the_local_key_passes_through(world) -> None:
    w = world
    with agent(w) as a, browser(w) as b:
        enable_pc(w)
        b.receive_json()
        b.send_json(cmd("select_patch", patch_id="U01-1"))
        got = a.receive_json()
        a.send_json({"type": "result", "req_id": got["req_id"], "ok": False,
                     "error": {"code": "pc_disabled_locally", "message": "off here"}})
        res = b.receive_json()
        assert res["req_id"] == "b1" and res["ok"] is False
        assert res["error"] == {"code": "pc_disabled_locally", "message": "off here"}


def test_list_and_sync_with_progress_come_back_to_the_asking_tab_only(world) -> None:
    w = world
    with agent(w) as a, browser(w) as asker, browser(w) as other:
        asker.send_json(cmd("sync_patches", req_id="mine"))
        got = a.receive_json()
        assert got["type"] == "sync_patches" and got["req_id"] != "mine"  # the server's own id
        a.send_json({"type": "progress", "req_id": got["req_id"], "done": 5, "total": 128})
        a.send_json({"type": "result", "req_id": got["req_id"], "ok": True,
                     "data": {"patches": [{"id": "U01-1", "name": "Clean"}]}})
        assert asker.receive_json() == {"type": "agent_progress", "req_id": "mine",
                                        "done": 5, "total": 128}
        res = asker.receive_json()
        assert res["type"] == "agent_result" and res["req_id"] == "mine"
        assert res["data"]["patches"][0]["name"] == "Clean"
        ping_pong(other)


def test_unknown_device_and_missing_agent_are_answered(world) -> None:
    w = world
    with browser(w) as b:
        b.send_json(cmd("list_patches"))
        assert b.receive_json()["error"]["code"] == "agent_offline"
        with agent(w):
            b.receive_json(), b.receive_json()
            b.send_json({**cmd("list_patches"), "device_id": "nope"})
            assert b.receive_json()["error"]["code"] == "no_device"
            b.send_json(cmd("select_patch"))  # no patch_id
            assert b.receive_json()["error"]["code"] == "bad_request"


def test_a_pending_request_fails_when_the_agent_drops(world) -> None:
    w = world
    with browser(w) as b:
        with agent(w) as a:
            b.receive_json(), b.receive_json()
            b.send_json(cmd("sync_patches"))
            assert a.receive_json()["type"] == "sync_patches"
        frames = [b.receive_json(), b.receive_json()]
    errors = [f for f in frames if f["type"] == "agent_result"]
    assert errors and errors[0]["error"]["code"] == "agent_offline"


# who may connect ----------------------------------------------------------------------------


def test_a_browser_cookie_cannot_open_the_agent_socket(world) -> None:
    w = world
    with pytest.raises(WebSocketDisconnect):
        with w["c"]["ada"].websocket_connect(AGENT_WS):
            pass
    browser_token = w["c"]["ada"].cookies.get("practice_session")  # even as a bearer token
    with pytest.raises(WebSocketDisconnect):
        with w["make"]().websocket_connect(AGENT_WS, headers=bearer(browser_token)):
            pass


def test_an_agent_token_cannot_open_live(world) -> None:
    w = world
    c = w["make"]()
    from woodshed.hosted.auth.google import COOKIE_NAME

    c.cookies.set(COOKIE_NAME, w["tok"]["ada"])
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect(LIVE_WS, headers=ORIGIN):
            pass


def test_a_cli_token_and_no_token_cannot_open_the_agent_socket(world, login) -> None:
    w = world
    _, cli = login(w["make"](), "ada@example.com", kind="cli")
    for headers in (bearer(cli), {}, {"Authorization": "Bearer nonsense"}):
        with pytest.raises(WebSocketDisconnect):
            with w["make"]().websocket_connect(AGENT_WS, headers=headers):
                pass


def test_a_web_page_origin_cannot_open_the_agent_socket(world) -> None:
    w = world
    with pytest.raises(WebSocketDisconnect):
        with w["make"]().websocket_connect(
            AGENT_WS, headers={**bearer(w["tok"]["ada"]), **ORIGIN}
        ):
            pass


# revoking -------------------------------------------------------------------------------------


def test_revoking_the_device_closes_its_socket_4003(world) -> None:
    w = world
    with agent(w) as a:
        rid = device_row_id(w["engine"], w["ids"]["ada"])
        r = w["c"]["ada"].delete(f"/api/v1/me/devices/{rid}", headers=ORIGIN)
        assert r.status_code == 200, r.text
        with pytest.raises(WebSocketDisconnect) as exc:
            a.receive_json()
    assert exc.value.code == 4003
    assert w["c"]["ada"].get("/api/v1/me/devices").json() == {"devices": []}
    with pytest.raises(WebSocketDisconnect):  # the token is dead for good
        with w["make"]().websocket_connect(AGENT_WS, headers=bearer(w["tok"]["ada"])):
            pass


def test_a_session_revoked_behind_the_servers_back_closes_4003(world) -> None:
    """The recheck poll, with no kick: whatever kills the session row closes the socket."""
    w = world
    with agent(w) as a:
        with Session(w["engine"]) as db:
            agents = select(models.AuthSession).where(models.AuthSession.kind == "agent")
            for row in db.exec(agents):
                row.revoked_at = iso(utcnow())
                db.add(row)
            db.commit()
        with pytest.raises(WebSocketDisconnect) as exc:
            a.receive_json()
    assert exc.value.code == 4003


# the REST side --------------------------------------------------------------------------------


def test_devices_are_listed_with_their_live_state(world) -> None:
    w = world
    with agent(w):
        (dev,) = w["c"]["ada"].get("/api/v1/me/devices").json()["devices"]
        assert dev["online"] is True and dev["send_program_changes"] is False
        assert dev["pc_allowed_locally"] is True
        assert sorted(dev["capabilities"]) == ["footswitch", "patches"]
    (dev,) = w["c"]["ada"].get("/api/v1/me/devices").json()["devices"]
    assert dev["online"] is False  # known, but not connected


def test_one_user_never_sees_or_edits_anothers_device(world) -> None:
    w = world
    with agent(w):
        pass
    rid = device_row_id(w["engine"], w["ids"]["ada"])
    bea = w["c"]["bea"]
    assert bea.get("/api/v1/me/devices").json() == {"devices": []}
    r = bea.patch(f"/api/v1/me/devices/{rid}", json={"send_program_changes": True}, headers=ORIGIN)
    assert r.status_code == 404
    assert bea.delete(f"/api/v1/me/devices/{rid}", headers=ORIGIN).status_code == 404
    with Session(w["engine"]) as db:
        row = db.get(models.AgentDevice, rid)
        assert row is not None and row.send_program_changes == 0
        assert db.get(models.AuthSession, row.session_id).revoked_at is None


def test_mutations_are_same_origin_guarded_and_need_a_cookie(world) -> None:
    w = world
    with agent(w):
        pass
    rid = device_row_id(w["engine"], w["ids"]["ada"])
    body = {"send_program_changes": True}
    bad = w["c"]["ada"].patch(
        f"/api/v1/me/devices/{rid}", json=body, headers={"Origin": "https://evil.test"}
    )
    assert bad.status_code == 403
    signed_out = w["make"]().patch(f"/api/v1/me/devices/{rid}", json=body, headers=ORIGIN)
    assert signed_out.status_code == 401
    # an agent's own bearer token is not a way to flip its own toggle
    r = w["make"]().patch(
        f"/api/v1/me/devices/{rid}", json=body, headers={**bearer(w["tok"]["ada"]), **ORIGIN}
    )
    assert r.status_code == 401
    assert w["c"]["ada"].patch(
        f"/api/v1/me/devices/{rid}", json={"send_program_changes": "maybe"}, headers=ORIGIN
    ).status_code == 422
