"""The agent <-> server <-> browser wire protocol, v1 (docs/09 section 6.4).

One set of pydantic models, imported by the agent *and* by the hosted server (the server's
only use of this package), so the two sides cannot drift apart. Every message is one JSON
object per frame and carries `"type"`. Requests carry `req_id` and get exactly one `result`.

Nothing here knows what a footswitch *means*: `input` is raw (kind, channel, number, value),
and the browser maps it to an action. Nothing here talks to hardware either.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, TypeAdapter, ValidationError

PROTOCOL_VERSION = 1

#: WebSocket close codes the server uses (docs/09 section 6.2, 6.4).
CLOSE_PROTOCOL_MISMATCH = 4001  # "update the agent"
CLOSE_BAD_HELLO = 4002
CLOSE_REVOKED = 4003  # the device was revoked, or its session died

Capability = Literal["patches", "footswitch", "capture"]
ErrorCode = Literal[
    "pc_disabled_locally",  # the agent's own local toggle is off (docs/09 section 6.5, key 2)
    "no_device",
    "timeout",
    "driver_error",
    "pc_disabled",  # the server's toggle is off (key 1); the server answers, never the agent
    "agent_offline",
    "bad_request",
]


class ProtocolError(ValueError):
    """A frame that is not valid protocol: not an object, an unknown type, a bad body, or a
    type this direction may not send."""


class _Msg(BaseModel):
    pass


# shared shapes ---------------------------------------------------------------------


class DeviceInfo(BaseModel):
    device_id: str
    driver: str
    name: str
    capabilities: set[Capability] = set()


class DeviceReport(DeviceInfo):
    """What the agent reports in `devices`: `pc_allowed_locally` is key 2 of section 6.5,
    reported so the UI can say which key is missing."""

    pc_allowed_locally: bool = False


class BrowserDevice(DeviceReport):
    """What the server tells a browser: the report plus the server-side state."""

    id: str  # agent_devices row id: the handle for PATCH/DELETE /me/devices/{id}
    online: bool = True
    send_program_changes: bool = False  # key 1 of section 6.5


class Patch(BaseModel):
    id: str  # driver-native, e.g. "U01-1"
    name: str
    index: int | None = None  # Program Change number when one exists


class DriverInfo(BaseModel):
    name: str
    version: str


class ErrorBody(BaseModel):
    code: ErrorCode
    message: str = ""


# agent <-> server --------------------------------------------------------------------


class Hello(_Msg):
    type: Literal["hello"] = "hello"
    protocol: int  # deliberately an int, not Literal[1]: a mismatch must parse, then be refused
    agent_version: str
    os: str
    drivers: list[DriverInfo] = []

    @property
    def compatible(self) -> bool:
        return self.protocol == PROTOCOL_VERSION


class Welcome(_Msg):
    type: Literal["welcome"] = "welcome"
    session_id: str
    display_name: str


class Devices(_Msg):
    type: Literal["devices"] = "devices"
    devices: list[DeviceReport]


class Input(_Msg):
    """Raw. Agent -> server, and relayed unchanged to the claiming browser socket."""

    type: Literal["input"] = "input"
    device_id: str
    kind: Literal["cc", "pc", "note"]
    channel: int
    number: int
    value: int
    at_ms: int


class PatchCurrent(_Msg):
    type: Literal["patch_current"] = "patch_current"
    device_id: str
    patch_id: str


class ListPatches(_Msg):
    type: Literal["list_patches"] = "list_patches"
    req_id: str
    device_id: str


class SyncPatches(_Msg):
    type: Literal["sync_patches"] = "sync_patches"
    req_id: str
    device_id: str


class SelectPatch(_Msg):
    type: Literal["select_patch"] = "select_patch"
    req_id: str
    device_id: str
    patch_id: str


class Progress(_Msg):
    type: Literal["progress"] = "progress"
    req_id: str
    done: int
    total: int


class Result(_Msg):
    type: Literal["result"] = "result"
    req_id: str
    ok: bool
    data: Any | None = None
    error: ErrorBody | None = None


class Ping(_Msg):
    type: Literal["ping"] = "ping"


class Pong(_Msg):
    type: Literal["pong"] = "pong"


# browser <-> server ------------------------------------------------------------------


class AgentStatus(_Msg):
    """S -> B: sent on connect and whenever it changes."""

    type: Literal["agent"] = "agent"
    online: bool
    devices: list[BrowserDevice] = []


class ClaimInput(_Msg):
    type: Literal["claim_input"] = "claim_input"


class AgentCmd(_Msg):
    type: Literal["agent_cmd"] = "agent_cmd"
    req_id: str
    device_id: str
    op: Literal["list_patches", "sync_patches", "select_patch"]
    args: dict[str, Any] = {}


class AgentResult(_Msg):
    type: Literal["agent_result"] = "agent_result"
    req_id: str
    ok: bool
    data: Any | None = None
    error: ErrorBody | None = None


class AgentProgress(_Msg):
    type: Literal["agent_progress"] = "agent_progress"
    req_id: str
    done: int
    total: int


class SetlistChanged(_Msg):
    type: Literal["setlist_changed"] = "setlist_changed"
    setlist_id: str
    version: int
    kind: str
    actor_display_name: str
    summary: str
    song_id: str | None = None


class RenderReady(_Msg):
    type: Literal["render_ready"] = "render_ready"
    key: str


Message = Annotated[
    Hello
    | Welcome
    | Devices
    | Input
    | PatchCurrent
    | ListPatches
    | SyncPatches
    | SelectPatch
    | Progress
    | Result
    | Ping
    | Pong
    | AgentStatus
    | ClaimInput
    | AgentCmd
    | AgentResult
    | AgentProgress
    | SetlistChanged
    | RenderReady,
    Field(discriminator="type"),
]
_ADAPTER: TypeAdapter[Any] = TypeAdapter(Message)

#: Every message type name, and who may send which (a server never has to trust a direction).
MESSAGE_TYPES = frozenset(
    m.model_fields["type"].default
    for m in (
        Hello, Welcome, Devices, Input, PatchCurrent, ListPatches, SyncPatches, SelectPatch,
        Progress, Result, Ping, Pong, AgentStatus, ClaimInput, AgentCmd, AgentResult,
        AgentProgress, SetlistChanged, RenderReady,
    )
)
AGENT_SENDS = frozenset({"hello", "devices", "input", "patch_current", "progress", "result",
                         "ping", "pong"})
SERVER_TO_AGENT = frozenset({"welcome", "list_patches", "sync_patches", "select_patch",
                             "ping", "pong"})
BROWSER_SENDS = frozenset({"claim_input", "agent_cmd", "ping"})
SERVER_TO_BROWSER = frozenset({"agent", "input", "patch_current", "agent_result",
                               "agent_progress", "setlist_changed", "render_ready", "pong"})


def parse(message: Any, *, allowed: frozenset[str] | None = None) -> Any:
    """A message dict -> its model. `allowed` restricts the types one direction may send.
    Raises `ProtocolError` for anything else; never any other exception."""
    if not isinstance(message, dict):
        raise ProtocolError("a frame must be a JSON object")
    kind = message.get("type")
    if not isinstance(kind, str) or kind not in MESSAGE_TYPES:
        raise ProtocolError(f"unknown message type: {kind!r}")
    if allowed is not None and kind not in allowed:
        raise ProtocolError(f"message type not allowed in this direction: {kind!r}")
    try:
        return _ADAPTER.validate_python(message)
    except ValidationError as exc:
        raise ProtocolError(f"bad {kind!r} message: {exc.error_count()} error(s)") from exc


def dump(model: BaseModel) -> dict[str, Any]:
    """A model -> the JSON-safe dict that goes on the wire (None fields are omitted)."""
    return model.model_dump(mode="json", exclude_none=True)
