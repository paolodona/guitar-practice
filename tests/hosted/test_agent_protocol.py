"""docs/09 section 6.4: the wire protocol, as pydantic models both sides import."""

from __future__ import annotations

import pytest
from practice_agent import protocol as p

DEVICE = {
    "device_id": "gx100-1",
    "driver": "gx100",
    "name": "GX-100",
    "capabilities": ["patches", "footswitch"],
}

SAMPLES: list[dict] = [
    {
        "type": "hello",
        "protocol": 1,
        "agent_version": "0.1.0",
        "os": "win32",
        "drivers": [{"name": "gx100", "version": "0.1"}],
    },
    {"type": "welcome", "session_id": "s1", "display_name": "Ada"},
    {"type": "devices", "devices": [{**DEVICE, "pc_allowed_locally": True}]},
    {
        "type": "input",
        "device_id": "gx100-1",
        "kind": "cc",
        "channel": 0,
        "number": 80,
        "value": 127,
        "at_ms": 1234,
    },
    {"type": "patch_current", "device_id": "gx100-1", "patch_id": "U01-1"},
    {"type": "list_patches", "req_id": "r1", "device_id": "gx100-1"},
    {"type": "sync_patches", "req_id": "r2", "device_id": "gx100-1"},
    {"type": "progress", "req_id": "r2", "done": 3, "total": 128},
    {"type": "select_patch", "req_id": "r3", "device_id": "gx100-1", "patch_id": "U01-1"},
    {"type": "result", "req_id": "r1", "ok": True, "data": {"patches": []}},
    {
        "type": "result",
        "req_id": "r3",
        "ok": False,
        "error": {"code": "pc_disabled_locally", "message": "off on this machine"},
    },
    {"type": "ping"},
    {"type": "pong"},
    {
        "type": "agent",
        "online": True,
        "devices": [
            {
                **DEVICE,
                "id": "row1",
                "online": True,
                "pc_allowed_locally": False,
                "send_program_changes": False,
            }
        ],
    },
    {"type": "claim_input"},
    {
        "type": "agent_cmd",
        "req_id": "b1",
        "device_id": "gx100-1",
        "op": "select_patch",
        "args": {"patch_id": "U01-1"},
    },
    {"type": "agent_result", "req_id": "b1", "ok": True},
    {"type": "agent_progress", "req_id": "b1", "done": 1, "total": 2},
    {"type": "render_ready", "key": "abc"},
    {
        "type": "setlist_changed",
        "setlist_id": "l1",
        "version": 2,
        "kind": "reordered",
        "actor_display_name": "Ada",
        "summary": "reordered the setlist",
    },
    {
        "type": "setlist_changed",
        "setlist_id": "l1",
        "version": 3,
        "kind": "entry_removed",
        "actor_display_name": "Ada",
        "summary": "removed 'Solo'",
        "song_id": "s1",
    },
]


def _canon(d: dict) -> dict:
    """Sets serialise as lists; compare capabilities order-insensitively."""
    d = dict(d)
    if "capabilities" in d:
        d["capabilities"] = sorted(d["capabilities"])
    for key in ("devices",):
        if key in d:
            d[key] = [_canon(x) for x in d[key]]
    return d


@pytest.mark.parametrize("sample", SAMPLES, ids=lambda s: s["type"] + str(s.get("ok", "")))
def test_every_message_round_trips(sample) -> None:
    model = p.parse(sample)
    assert model.type == sample["type"]
    assert _canon(p.dump(model)) == _canon(sample)
    assert p.parse(p.dump(model)) == model


def test_every_message_type_has_a_sample() -> None:
    assert {s["type"] for s in SAMPLES} == set(p.MESSAGE_TYPES)


def test_unknown_type_is_rejected() -> None:
    with pytest.raises(p.ProtocolError):
        p.parse({"type": "reboot_pedal"})
    with pytest.raises(p.ProtocolError):
        p.parse({"no": "type"})
    with pytest.raises(p.ProtocolError):
        p.parse("not a dict")  # type: ignore[arg-type]


def test_a_bad_body_is_rejected() -> None:
    with pytest.raises(p.ProtocolError):
        p.parse({"type": "input", "device_id": "x", "kind": "sysex", "channel": 0,
                 "number": 0, "value": 0, "at_ms": 0})
    with pytest.raises(p.ProtocolError):
        p.parse({"type": "result", "req_id": "r", "ok": False,
                 "error": {"code": "made_up", "message": "m"}})


def test_direction_restricts_what_may_be_parsed() -> None:
    p.parse({"type": "hello", "protocol": 1, "agent_version": "x", "os": "x", "drivers": []},
            allowed=p.AGENT_SENDS)
    with pytest.raises(p.ProtocolError):  # an agent may not send a browser-only message
        p.parse({"type": "claim_input"}, allowed=p.AGENT_SENDS)
    with pytest.raises(p.ProtocolError):  # nor a browser a pedal command
        p.parse({"type": "select_patch", "req_id": "r", "device_id": "d", "patch_id": "p"},
                allowed=p.BROWSER_SENDS)


def test_protocol_mismatch_is_detectable() -> None:
    assert p.PROTOCOL_VERSION == 1
    ok = p.parse({"type": "hello", "protocol": 1, "agent_version": "x", "os": "x", "drivers": []})
    old = p.parse({"type": "hello", "protocol": 0, "agent_version": "x", "os": "x", "drivers": []})
    new = p.parse({"type": "hello", "protocol": 2, "agent_version": "x", "os": "x", "drivers": []})
    assert ok.compatible and not old.compatible and not new.compatible
