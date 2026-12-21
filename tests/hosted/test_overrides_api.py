# ruff: noqa: F811
"""docs/09 task 3.4: per-user overrides in every payload."""

from __future__ import annotations

from sqlmodel import Session
from world34 import API, entry_of, song_of, world  # noqa: F401

from woodshed import loudness
from woodshed.hosted import domain
from woodshed.hosted.db import models


def put(w, who, body, song=None):
    return w["c"][who].put(f"{API}/{w['sid']}/my-overrides/{song or w['song']}", json=body)


def owner_default(w, **body):
    return w["c"]["ada"].patch(f"{API}/{w['sid']}/entries/{w['eid']}", json=body)


def test_resolution_is_override_then_entry_then_derived(world) -> None:
    w = world
    assert song_of(w, "bea")["shift"] == {"value": -1, "source": "derived"}
    assert owner_default(w, default_shift=2, confirm_affected=1).status_code == 200
    assert song_of(w, "bea")["shift"] == {"value": 2, "source": "entry"}
    assert put(w, "bea", {"shift": 0}).status_code == 200  # explicit zero is a decision
    assert song_of(w, "bea")["shift"] == {"value": 0, "source": "override"}
    assert put(w, "bea", {"shift": None}).status_code == 200  # null clears
    assert song_of(w, "bea")["shift"] == {"value": 2, "source": "entry"}


def test_a_members_override_changes_only_their_own_shift(world) -> None:
    w = world
    assert put(w, "bea", {"shift": 3}).status_code == 200
    assert song_of(w, "bea")["shift"]["value"] == 3
    assert song_of(w, "ada")["shift"] == {"value": -1, "source": "derived"}
    assert entry_of(w, "ada")["shift"]["value"] == -1
    assert entry_of(w, "bea")["shift"] == {"value": 3, "source": "override"}


def test_owner_default_moves_members_without_an_override_and_spares_the_rest(world) -> None:
    w = world
    with Session(w["engine"]) as db:  # Cat joins; Bea overrides, Cat does not
        db.add(models.SetlistMember(setlist_id=w["sid"], user_id=w["ids"]["cat"], role="member"))
        db.commit()
    assert put(w, "bea", {"shift": 4}).status_code == 200
    r = owner_default(w, default_shift=1, confirm_affected=1)  # only Cat is affected
    assert r.status_code == 200, r.text
    assert song_of(w, "bea")["shift"] == {"value": 4, "source": "override"}
    assert song_of(w, "cat")["shift"] == {"value": 1, "source": "entry"}
    assert entry_of(w, "cat")["shift"] == {"value": 1, "source": "entry"}


def test_override_validation_and_access(world) -> None:
    w = world
    assert put(w, "bea", {"shift": 7}).status_code == 422
    assert put(w, "bea", {"tempo_pct": 10}).status_code == 422
    assert put(w, "bea", {"gain_db": 25}).status_code == 422
    assert put(w, "cat", {"shift": 1}).status_code == 404  # stranger
    assert put(w, "bea", {"shift": 1}, song="nope").status_code == 404  # no such entry
    assert w["c"]["ada"].put(f"{API}/{w['sid']}/my-overrides/{w['song']}",
                             json={"shift": 2}).status_code == 200  # the owner too, for herself
    assert song_of(w, "ada")["shift"] == {"value": 2, "source": "override"}
    assert song_of(w, "bea")["shift"]["source"] == "derived"


def test_override_returns_the_resolved_values_and_clearing_all_deletes_the_row(world) -> None:
    w = world
    r = put(w, "bea", {"shift": 2, "tempo_pct": 80, "gain_db": -3})
    assert r.json()["shift"] == {"value": 2, "source": "override"}
    assert r.json()["tempo_pct"] == 80 and r.json()["gain_db"] == -3
    put(w, "bea", {"shift": None, "tempo_pct": None, "gain_db": None})
    with Session(w["engine"]) as db:
        assert db.get(models.UserEntryOverride, (w["ids"]["bea"], w["sid"], w["song"])) is None


def test_overrides_write_no_change_row_and_do_not_bump_the_version(world) -> None:
    w = world
    put(w, "bea", {"shift": 2})
    with Session(w["engine"]) as db:
        assert db.get(models.Setlist, w["sid"]).version == 0


def test_override_survives_remove_and_readd(world) -> None:
    w = world
    put(w, "bea", {"shift": 5})
    base = f"{API}/{w['sid']}"
    assert w["c"]["ada"].request("DELETE", f"{base}/entries/{w['eid']}",
                                 json={"confirm_affected": 1}).status_code == 200
    r = w["c"]["ada"].post(f"{base}/entries", json={"song_id": w["song"], "expected_version": 1})
    assert r.status_code == 201, r.text
    assert song_of(w, "bea")["shift"] == {"value": 5, "source": "override"}


def test_gain_adds_to_loudness_gain_clamped(world) -> None:
    w = world
    with Session(w["engine"]) as db:
        s = db.get(models.Song, w["song"])
        s.loudness_lufs, s.loudness_peak_dbfs = -21.6, -6.0
        db.add(s)
        db.commit()
    base = loudness.gain_db(-21.6, -6.0)
    assert song_of(w, "bea")["loudness_gain_db"] == base
    put(w, "bea", {"gain_db": -3})
    body = song_of(w, "bea")
    assert body["gain_db"] == -3 and body["loudness_gain_db"] == base - 3
    assert song_of(w, "ada")["loudness_gain_db"] == base
    put(w, "bea", {"gain_db": 24})
    assert song_of(w, "bea")["loudness_gain_db"] == min(base + 24, 24)
    assert domain.combined_gain_db(20.0, 24.0) == 24.0
    assert domain.combined_gain_db(-20.0, -24.0) == -24.0


def test_tempo_pct_scales_the_target_for_readiness_behind_one_function(world) -> None:
    w = world
    assert domain.scaled_target_speed(100.0, 80.0) == 80.0
    assert domain.scaled_target_speed(100.0, 100.0) == 100.0
    with Session(w["engine"]) as db:
        for bea in (w["ids"]["bea"], w["ids"]["ada"]):
            db.add(models.Section(user_id=bea, song_id=w["song"], key="riff", name="riff",
                                  start_s=0, end_s=50, snapped="free", target_speed=100.0))
            for i in range(3):
                db.add(models.Rep(id=f"{bea}{i}", user_id=bea, song_id=w["song"],
                                  section_key="riff", t=f"2026-02-01T10:0{i}:00Z", speed=50.0,
                                  semitones=0, pass_=1, clean=1, loop_s=5.0, source="ui"))
        db.commit()
    before = song_of(w, "bea")["readiness"]["ratio"]
    assert before == song_of(w, "ada")["readiness"]["ratio"] > 0
    put(w, "bea", {"tempo_pct": 50})
    assert song_of(w, "bea")["readiness"]["ratio"] > before
    assert song_of(w, "ada")["readiness"]["ratio"] == before
    # the section payload still shows the real target, only readiness is scaled
    sec = [s for s in song_of(w, "bea")["sections"] if s["id"] == "riff"][0]
    assert sec["target_speed"] == 100.0
