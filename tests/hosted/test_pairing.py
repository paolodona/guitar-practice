"""docs/09 section 6.2: a signed-in browser makes a one-time code; a client trades it for a
bearer session of that kind. Only hashes are stored; failures go through the PairLimiter."""

from __future__ import annotations

from sqlmodel import Session, select

from woodshed.hosted.auth.google import hash_token, iso, parse_iso, utcnow
from woodshed.hosted.auth.pairing import ALPHABET
from woodshed.hosted.db.models import AuthSession, PairingCode

CODES = "/api/v1/me/pairing-codes"
PAIR = "/api/v1/auth/pair"


def _code(client, kind="cli") -> dict:
    res = client.post(CODES, json={"kind": kind})
    assert res.status_code == 200, res.text
    return res.json()


def _pair(client, code, kind="cli", label="my-pc"):
    return client.post(PAIR, json={"code": code, "label": label, "kind": kind})


def test_code_shape_and_expiry(client, login) -> None:
    login(client)
    body = _code(client, "agent")
    code = body["code"]
    assert len(code) == 9 and code[4] == "-"
    assert set(code.replace("-", "")) <= set(ALPHABET)
    assert not set("01OIL") & set(code)
    ttl = parse_iso(body["expires_at"]) - utcnow()
    assert 9 * 60 < ttl.total_seconds() <= 10 * 60


def test_code_requires_browser_session(client, login) -> None:
    assert client.post(CODES, json={"kind": "cli"}).status_code == 401
    _, token = login(client, kind="cli")
    client.cookies.clear()
    res = client.post(CODES, json={"kind": "cli"}, headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 401


def test_code_rejects_bad_kind_and_foreign_origin(client, login) -> None:
    login(client)
    assert client.post(CODES, json={"kind": "browser"}).status_code == 422
    res = client.post(CODES, json={"kind": "cli"}, headers={"Origin": "https://evil.test"})
    assert res.status_code == 403


def test_pair_returns_token_once_and_stores_only_hashes(client, engine, login) -> None:
    uid, _ = login(client)
    code = _code(client, "cli")["code"]
    client.cookies.clear()  # the CLI has no cookie
    res = _pair(client, code, "cli", "laptop")
    assert res.status_code == 200
    token = res.json()["token"]
    with Session(engine) as db:
        rows = db.exec(select(AuthSession).where(AuthSession.kind == "cli")).all()
        assert len(rows) == 1
        assert rows[0].token_hash == hash_token(token) and rows[0].user_id == uid
        assert rows[0].label == "laptop"
        assert parse_iso(rows[0].expires_at) > utcnow().replace(microsecond=0) and (
            parse_iso(rows[0].expires_at) - utcnow()
        ).days >= 364
        pc = db.exec(select(PairingCode)).one()
        assert pc.code_hash == hash_token(code.replace("-", ""))
        assert pc.used_at is not None
        dump = repr([r.model_dump() for r in rows]) + repr(pc.model_dump())
        assert token not in dump and code.replace("-", "") not in dump


def test_code_is_single_use(client, login) -> None:
    login(client)
    code = _code(client)["code"]
    client.cookies.clear()
    assert _pair(client, code).status_code == 200
    assert _pair(client, code).status_code == 401


def test_code_is_forgiving_of_case_and_dash(client, login) -> None:
    login(client)
    code = _code(client)["code"]
    client.cookies.clear()
    assert _pair(client, code.lower().replace("-", " ")).status_code == 200


def test_expired_code_refused(client, engine, login) -> None:
    login(client)
    code = _code(client)["code"]
    with Session(engine) as db:
        pc = db.exec(select(PairingCode)).one()
        pc.expires_at = iso(utcnow().replace(year=2000))
        db.add(pc)
        db.commit()
    client.cookies.clear()
    assert _pair(client, code).status_code == 401


def test_kind_mismatch_refused(client, login) -> None:
    login(client)
    code = _code(client, "agent")["code"]
    client.cookies.clear()
    assert _pair(client, code, "cli").status_code == 401


def test_mismatch_does_not_burn_the_code(client, login) -> None:
    login(client)
    code = _code(client, "agent")["code"]
    client.cookies.clear()
    assert _pair(client, code, "cli").status_code == 401
    assert _pair(client, code, "agent").status_code == 200


def test_pair_bad_body_is_422(client) -> None:
    assert client.post(PAIR, json={"code": "X"}).status_code == 422
    assert client.post(PAIR, json={"code": "X", "kind": "browser"}).status_code == 422


def test_wrong_guesses_are_limited(client, login) -> None:
    login(client)
    code = _code(client)["code"]
    client.cookies.clear()
    for _ in range(5):
        assert _pair(client, "WRONGGGG").status_code == 401
    res = _pair(client, code)  # even the right code is refused once blocked
    assert res.status_code == 429
    assert res.headers["retry-after"]


def test_disabled_user_cannot_pair(client, engine, login) -> None:
    from woodshed.hosted.db.models import User

    uid, _ = login(client)
    code = _code(client)["code"]
    with Session(engine) as db:
        u = db.get(User, uid)
        u.disabled_at = iso(utcnow())
        db.add(u)
        db.commit()
    client.cookies.clear()
    assert _pair(client, code).status_code == 401


def test_paired_tokens_are_confined_by_kind(client, login) -> None:
    login(client)
    cli_code = _code(client, "cli")["code"]
    agent_code = _code(client, "agent")["code"]
    client.cookies.clear()
    cli = _pair(client, cli_code, "cli").json()["token"]
    agent = _pair(client, agent_code, "agent").json()["token"]
    h = lambda t: {"Authorization": f"Bearer {t}"}  # noqa: E731
    # cli: export is allowed, a cookie-only route is not
    assert client.get("/api/v1/export", headers=h(cli)).status_code == 200
    assert client.get("/api/v1/me/storage", headers=h(cli)).status_code == 401
    assert client.get("/api/v1/songs", headers=h(cli)).status_code == 401
    # agent: no import/export, no cookie routes
    assert client.get("/api/v1/export", headers=h(agent)).status_code == 401
    assert client.get("/api/v1/import/summary", headers=h(agent)).status_code == 401
    assert client.get("/api/v1/me/storage", headers=h(agent)).status_code == 401
    assert client.get("/api/v1/import/summary", headers=h(cli)).status_code == 200
