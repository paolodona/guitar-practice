"""Devices (docs/09 sections 3.2, 6.2, 6.5, task 5.2).

    GET    /me/devices        -> {devices:[...]}  this user's agent devices
    PATCH  /me/devices/{id}   {send_program_changes: bool}   key 1 of 2 (default off)
    DELETE /me/devices/{id}   revokes the agent's session; its socket closes with 4003

Everything is scoped to the signed-in user: another user's device id is a 404, the same as
one that does not exist. Mutations are same-origin guarded.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict
from sqlmodel import col, delete, select

from .. import live
from ..auth.deps import CurrentUser, Db, require_same_origin
from ..auth.google import iso, utcnow
from ..db.models import AgentDevice, AuthSession
from ..errors import ApiError

router = APIRouter(tags=["devices"])


class DevicePatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    send_program_changes: bool


def _own(db, user_id: str, device_id: str) -> tuple[AgentDevice, AuthSession]:
    row = db.get(AgentDevice, device_id)
    session = db.get(AuthSession, row.session_id) if row else None
    if (
        row is None
        or session is None
        or session.user_id != user_id
        or session.kind != "agent"
        or session.revoked_at is not None
    ):
        raise ApiError(404, "not_found")
    return row, session


def _view(row: AgentDevice, session: AuthSession, online) -> dict:
    report = online.get((session.id, row.driver, row.device_id))
    return {
        "id": row.id,
        "driver": row.driver,
        "device_id": row.device_id,
        "name": row.name,
        "agent_label": session.label,
        "send_program_changes": bool(row.send_program_changes),
        "online": report is not None,
        "capabilities": sorted(report.capabilities) if report else [],
        "pc_allowed_locally": report.pc_allowed_locally if report else False,
    }


@router.get("/me/devices")
def list_devices(db: Db, user: CurrentUser) -> dict:
    online = live.hub.online_devices(user.id)
    rows = db.exec(
        select(AgentDevice, AuthSession)
        .join(AuthSession, col(AuthSession.id) == col(AgentDevice.session_id))
        .where(
            AuthSession.user_id == user.id,
            AuthSession.kind == "agent",
            col(AuthSession.revoked_at).is_(None),
        )
        .order_by(col(AgentDevice.name), col(AgentDevice.id))
    ).all()
    return {"devices": [_view(r, s, online) for r, s in rows]}


@router.patch("/me/devices/{device_id}", dependencies=[Depends(require_same_origin)])
def patch_device(device_id: str, body: DevicePatch, db: Db, user: CurrentUser) -> dict:
    row, session = _own(db, user.id, device_id)
    row.send_program_changes = int(body.send_program_changes)
    db.add(row)
    db.commit()
    live.hub.publish_agent_status(user.id, db.get_bind())
    return _view(row, session, live.hub.online_devices(user.id))


@router.delete("/me/devices/{device_id}", dependencies=[Depends(require_same_origin)])
def delete_device(device_id: str, db: Db, user: CurrentUser) -> dict:
    _, session = _own(db, user.id, device_id)
    session.revoked_at = iso(utcnow())
    db.add(session)
    db.exec(delete(AgentDevice).where(col(AgentDevice.session_id) == session.id))
    db.commit()
    live.hub.kick_agent_session(session.id)
    return {"ok": True}
