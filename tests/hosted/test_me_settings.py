"""`GET/PUT /api/v1/me/settings`: the per-user replacement for the old `/api/config` that
`web/midi.js` and `web/gx100.js` read. Three groups -- `defaults`, `midi`, `gx100` -- stored in
`users.settings_json`; a PUT replaces each group it names and leaves the others alone."""

from __future__ import annotations

import json

from sqlmodel import Session

from woodshed.hosted.db.models import User

URL = "/api/v1/me/settings"


def test_signed_out_is_401(client) -> None:
    assert client.get(URL).status_code == 401
    assert client.put(URL, json={}).status_code == 401


def test_get_returns_every_group_with_defaults(client, login) -> None:
    login(client)
    body = client.get(URL).json()
    assert set(body) == {"defaults", "midi", "gx100", "fretboard"}
    assert body["defaults"]["start_speed"] == 50.0 and body["defaults"]["reps_to_advance"] == 3
    assert body["midi"] == {"input": "", "channel": 1, "map": {}}
    assert body["gx100"] == {"send_program_changes": False, "midi_output": ""}
    assert client.get(URL).headers["cache-control"] == "no-store"


def test_put_replaces_only_the_named_group_and_persists(client, login, engine) -> None:
    uid, _ = login(client)
    midi = {"input": "FS-1", "channel": 2, "map": {"64": "play_pause"}}
    res = client.put(URL, json={"midi": midi})
    assert res.status_code == 200, res.text
    assert res.json()["midi"] == {"input": "FS-1", "channel": 2, "map": {"64": "play_pause"}}
    assert res.json()["gx100"]["send_program_changes"] is False
    res = client.put(URL, json={"gx100": {"send_program_changes": True, "midi_output": "GX"}})
    assert res.json()["midi"]["input"] == "FS-1"  # untouched
    assert client.get(URL).json()["gx100"] == {"send_program_changes": True, "midi_output": "GX"}
    with Session(engine) as db:
        stored = json.loads(db.get(User, uid).settings_json)
    assert set(stored) == {"midi", "gx100"}  # a group never set is not stored


def test_put_is_per_user(client, login) -> None:
    login(client, "ada@example.com")
    client.put(URL, json={"gx100": {"send_program_changes": True}})
    login(client, "bo@example.com")
    assert client.get(URL).json()["gx100"]["send_program_changes"] is False


def test_put_validates(client, login) -> None:
    login(client)
    for bad in (
        {"nope": {}},
        {"midi": {"channel": 17}},
        {"midi": {"channel": 0}},
        {"midi": {"map": {"abc": "play_pause"}}},
        {"midi": {"bogus": 1}},
        {"gx100": {"send_program_changes": "maybe"}},
        {"defaults": {"start_speed": -5}},
        {"defaults": {"reps_to_advance": 0}},
        {"defaults": {"ladder_step": 0}},
    ):
        assert client.put(URL, json=bad).status_code == 422, bad
    assert client.get(URL).json()["midi"]["channel"] == 1


def test_put_enforces_same_origin(client, login) -> None:
    login(client)
    res = client.put(URL, json={}, headers={"Origin": "https://evil.test"})
    assert res.status_code == 403


def test_a_corrupt_stored_blob_degrades_to_defaults(client, login, engine) -> None:
    uid, _ = login(client)
    with Session(engine) as db:
        u = db.get(User, uid)
        u.settings_json = "not json"
        db.add(u)
        db.commit()
    assert client.get(URL).json()["midi"]["channel"] == 1


def test_auto_advance_is_on_by_default_and_can_be_turned_off(client, login) -> None:
    """Paolo, 2026-12-22: a short section left looping for a friend climbed the ladder by itself
    and ended up marked done. Auto speed-up is a per-person choice; on unless turned off."""
    login(client)
    defaults = client.get(URL).json()["defaults"]
    assert defaults["auto_advance"] is True
    res = client.put(URL, json={"defaults": {**defaults, "auto_advance": False}})
    assert res.status_code == 200, res.text
    assert client.get(URL).json()["defaults"]["auto_advance"] is False
