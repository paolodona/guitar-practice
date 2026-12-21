"""Paired devices (docs/09 section 6.2), lifted from discorso (engine/src/zibzib/auth/pairing.py):
a signed-in browser user makes a short code, a client (the agent, the migrate CLI) trades it
for a long-lived bearer session of the code's kind. The code is single use and lives ten
minutes; only its sha256 is stored, and so is only the token's. `PairLimiter` lives in
`auth/limiter.py` and is applied by the router."""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta

from sqlmodel import Session, select

from ..db.models import PairingCode, User
from .google import DEVICE_DAYS, hash_token, iso, open_session, utcnow

# No 0/O, 1/I/L: the code is read off a screen and typed on a PC.
ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
CODE_LENGTH = 8
CODE_MINUTES = 10
KINDS = ("cli", "agent")


def normalise_code(raw: str) -> str:
    return "".join(c for c in raw.upper() if c.isalnum())


def format_code(code: str) -> str:
    return f"{code[:4]}-{code[4:]}"


def make_code(
    db: Session, user_id: str, kind: str, now: datetime | None = None
) -> tuple[str, PairingCode]:
    """A fresh code for `user_id`; returns it formatted `ABCD-EFGH` (shown once)."""
    now = now or utcnow()
    code = "".join(secrets.choice(ALPHABET) for _ in range(CODE_LENGTH))
    row = PairingCode(
        code_hash=hash_token(code),
        user_id=user_id,
        kind=kind,
        created_at=iso(now),
        expires_at=iso(now + timedelta(minutes=CODE_MINUTES)),
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return format_code(code), row


def redeem(
    db: Session, raw_code: str, kind: str, label: str | None, now: datetime | None = None
) -> str | None:
    """The bearer token for a good, unused, unexpired code of this `kind` whose user is
    still enabled; None otherwise (a wrong-kind try does not burn the code)."""
    now = now or utcnow()
    row = db.exec(
        select(PairingCode).where(PairingCode.code_hash == hash_token(normalise_code(raw_code)))
    ).first()
    if row is None or row.used_at is not None or row.expires_at <= iso(now) or row.kind != kind:
        return None
    user = db.get(User, row.user_id)
    if user is None or user.disabled_at is not None:
        return None
    row.used_at = iso(now)  # one use only
    db.add(row)
    token = open_session(db, row.user_id, kind=row.kind, days=DEVICE_DAYS, label=label, now=now)
    db.commit()
    return token
