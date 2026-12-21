"""`GET /auth/me` reports `capabilities.devices` from what the server can know: this user has a
paired agent that has reported a device. (Whether one is online right now arrives later over the
live socket, and Web MIDI is the browser's own business; both are merged in the client.)"""

from __future__ import annotations

from sqlmodel import Session, select

from woodshed.hosted.auth.google import iso, utcnow
from woodshed.hosted.db.models import AgentDevice, AuthSession


def _devices(client) -> bool:
    return client.get("/api/v1/auth/me").json()["capabilities"]["devices"]


def _pair_agent(engine, login, client, email="ada@example.com", *, device=True, revoked=False):
    uid, _ = login(client, email, kind="agent")
    with Session(engine) as db:
        row = db.exec(select(AuthSession).where(AuthSession.user_id == uid,
                                                AuthSession.kind == "agent")).one()
        if device:
            db.add(AgentDevice(session_id=row.id, driver="gx100", device_id="gx100-1",
                               name="GX-100"))
        if revoked:
            row.revoked_at = iso(utcnow())
            db.add(row)
        db.commit()
    return uid


def test_no_paired_agent_means_no_devices(client, login) -> None:
    login(client)
    assert _devices(client) is False


def test_an_agent_that_has_reported_a_device_turns_devices_on(client, login, engine) -> None:
    login(client)
    _pair_agent(engine, login, client)
    assert _devices(client) is True


def test_an_agent_that_never_reported_a_device_does_not(client, login, engine) -> None:
    login(client)
    _pair_agent(engine, login, client, device=False)
    assert _devices(client) is False


def test_a_revoked_agent_does_not(client, login, engine) -> None:
    login(client)
    _pair_agent(engine, login, client, revoked=True)
    assert _devices(client) is False


def test_someone_elses_agent_does_not_count(client, login, make_client, engine) -> None:
    login(client)
    _pair_agent(engine, login, make_client(), "bo@example.com")
    assert _devices(client) is False


def test_the_other_capabilities_stay_hidden(client, login, engine) -> None:
    login(client)
    _pair_agent(engine, login, client)
    caps = client.get("/api/v1/auth/me").json()["capabilities"]
    assert caps == {"devices": True, "capture": False, "library_scan": False,
                    "spotify_import": False}
