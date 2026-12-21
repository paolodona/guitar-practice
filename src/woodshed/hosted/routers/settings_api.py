"""`GET/PUT /me/settings`: per-user settings, the hosted stand-in for the old `/api/config`.

Three groups, shaped exactly like `woodshed.config` so `web/midi.js` (`midi.input`, `midi.map`)
and `web/gx100.js` (`gx100.send_program_changes`, `gx100.midi_output`) read the same keys:

    {"defaults": {start_speed, ladder_step, reps_to_advance, pre_roll_beats, auto_confirm,
                  weight_gap, weight_cold, weight_gig},
     "midi":     {input, channel, map: {"<cc>": "<action>"}},
     "gx100":    {send_program_changes, midi_output}}

Stored in `users.settings_json`, only the groups the user has set; GET fills the rest from the
model defaults, so a default can change without a migration. PUT takes any subset of the
groups and replaces each one it names (validated, unknown keys refused) -- it never touches
the others. Nothing here is a secret. `gx100.send_program_changes` stays off until the user
turns it on (CLAUDE.md: no Program Change without an explicit toggle)."""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field

from woodshed.config import Defaults, Gx100, Midi

from ..auth.deps import CurrentUser, Db, require_same_origin
from ..db.models import User

router = APIRouter(tags=["me"])


class DefaultsIn(Defaults):
    model_config = ConfigDict(extra="forbid")
    start_speed: float = Field(50.0, gt=0, le=200)
    ladder_step: float = Field(5.0, gt=0, le=100)
    reps_to_advance: int = Field(3, ge=1, le=50)
    pre_roll_beats: float = Field(4.0, ge=0, le=16)


class MidiIn(Midi):
    model_config = ConfigDict(extra="forbid")
    channel: int = Field(1, ge=1, le=16)
    map: dict[int, str] = Field(default_factory=dict)


class Gx100In(Gx100):
    model_config = ConfigDict(extra="forbid")
    send_program_changes: bool = False


class SettingsIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    defaults: DefaultsIn | None = None
    midi: MidiIn | None = None
    gx100: Gx100In | None = None


GROUPS = {"defaults": DefaultsIn, "midi": MidiIn, "gx100": Gx100In}


def _stored(user: User) -> dict:
    try:
        data = json.loads(user.settings_json or "{}")
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def settings_payload(user: User) -> dict:
    """The full document: what the user set, defaults for the rest. A group that no longer
    validates (an old shape) falls back to its defaults rather than failing the screen."""
    stored, out = _stored(user), {}
    for name, model in GROUPS.items():
        try:
            out[name] = model.model_validate(stored.get(name) or {}).model_dump(mode="json")
        except ValueError:
            out[name] = model().model_dump(mode="json")
    return out


@router.get("/me/settings")
def get_settings(user: CurrentUser) -> dict:
    return settings_payload(user)


@router.put("/me/settings", dependencies=[Depends(require_same_origin)])
def put_settings(body: SettingsIn, db: Db, user: CurrentUser) -> dict:
    stored = _stored(user)
    for name in GROUPS:
        group = getattr(body, name)
        if group is not None:
            stored[name] = group.model_dump(mode="json")
    user.settings_json = json.dumps(stored, sort_keys=True)
    db.add(user)
    db.commit()
    db.refresh(user)
    return settings_payload(user)
