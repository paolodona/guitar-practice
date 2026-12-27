"""`/api/v1/fretboard`: the trainer's own append-only ledger."""

from __future__ import annotations

import io
import json
import zipfile

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DatabaseError

URL = "/api/v1/fretboard"
POST = f"{URL}/answers"


def body(id="a1", **extra):
    return {"id": id, "round": "r1", "t": "2026-12-26T10:00:00Z", "string": 3, "fret": 2,
            "seconds": 1.2, "missed": False, "source": "mic", "tuning": "D standard",
            "instrument": "guitar", **extra}


def cell(client, string=3, fret=2):
    return next(p for p in client.get(URL).json()["positions"]
                if (p["string"], p["fret"]) == (string, fret))


def test_signed_out_is_401(client) -> None:
    assert client.get(URL).status_code == 401
    assert client.post(POST, json=body()).status_code == 401


def test_an_answer_shows_on_the_neck_and_a_retry_is_a_no_op(client, login) -> None:
    login(client)
    assert client.get(URL).json()["total"] == 108
    r = client.post(POST, json=body())
    assert (r.status_code, r.json()) == (201, {"id": "a1", "duplicate": False})
    r = client.post(POST, json=body())
    assert (r.status_code, r.json()) == (200, {"id": "a1", "duplicate": True})
    assert cell(client)["answers"] == 1


def test_answers_are_private(client, login) -> None:
    login(client, "ada@example.com")
    client.post(POST, json=body())
    login(client, "bea@example.com")
    assert cell(client)["answers"] == 0
    r = client.post(POST, json=body())
    assert (r.status_code, r.json()) == (409, {"error": "id_in_use"})


@pytest.mark.parametrize("bad", [
    {"fret": 18}, {"string": 6}, {"string": -1}, {"seconds": -1}, {"source": "ear"},
    {"tuning": "Banjo"}, {"instrument": "banjo"},
    {"instrument": "bass4", "string": 4}, {"t": "2026-12-26T10:00:00"},
    {"t": "yesterday"}, {"id": ""},
])
def test_a_bad_answer_is_refused_and_not_stored(client, login, bad) -> None:
    login(client)
    assert client.post(POST, json=body(**bad)).status_code in (400, 422)
    assert all(p["answers"] == 0 for p in client.get(URL).json()["positions"])


def test_the_table_is_append_only(client, login, engine) -> None:
    uid, _ = login(client)
    client.post(POST, json=body())
    for sql in ("UPDATE fret_answers SET seconds = 0", "DELETE FROM fret_answers"):
        with pytest.raises(DatabaseError, match="append-only"), engine.begin() as c:
            c.execute(text(sql))
    with engine.begin() as c:  # the one way out, as for reps: an account purge
        c.execute(text("INSERT INTO purge_grants(user_id) VALUES (:u)"), {"u": uid})
        c.execute(text("DELETE FROM fret_answers WHERE user_id = :u"), {"u": uid})


def test_answers_are_in_the_export(client, login) -> None:
    login(client)
    client.post(POST, json=body())
    with zipfile.ZipFile(io.BytesIO(client.get("/api/v1/export").content)) as z:
        line = json.loads(z.read("practice/fretboard.jsonl"))
    assert line == body()


def test_my_tuning_is_a_setting(client, login) -> None:
    login(client)
    url = "/api/v1/me/settings"
    assert client.get(url).json()["fretboard"] == {
        "instrument": "guitar", "tuning": "E standard", "answer_with": "mic",
        "say": True, "play": True}
    r = client.put(url, json={"fretboard": {"tuning": "D standard", "say": False}})
    assert r.json()["fretboard"]["tuning"] == "D standard"
    assert client.put(url, json={"fretboard": {"tuning": "Banjo"}}).status_code in (400, 422)


def test_each_instrument_is_learnt_separately(client, login) -> None:
    login(client)
    client.post(POST, json=body())
    client.post(POST, json=body("a2", instrument="bass5", string=0, fret=3))
    without = {k: v for k, v in body("a3", fret=4).items() if k != "instrument"}
    assert client.post(POST, json=without).status_code == 201  # an older page: it is a guitar

    def played(url):
        return [(p["string"], p["fret"]) for p in client.get(url).json()["positions"]
                if p["answers"]]
    assert played(URL) == [(3, 2), (3, 4)]
    assert played(f"{URL}?instrument=bass5") == [(0, 3)]
    client.put("/api/v1/me/settings", json={"fretboard": {"instrument": "bass5"}})
    assert played(URL) == [(0, 3)]  # my settings say which one, unless the request does
    assert client.get(f"{URL}?instrument=banjo").status_code == 400
    assert client.put("/api/v1/me/settings",
                      json={"fretboard": {"instrument": "banjo"}}).status_code in (400, 422)
