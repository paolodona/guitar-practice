"""Reps and progress router (docs/09 task 2.6): the append-only ledger over HTTP, and the
equivalence with the file ledger that Phase 6's verify step leans on."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

import pytest
from sqlmodel import Session, select

from woodshed import ledger, manifest, practice
from woodshed.hosted import domain
from woodshed.hosted.db import models

DURATION = 200.0
NOW = datetime(2026, 12, 21, 12, 0, tzinfo=UTC)


@pytest.fixture
def world(engine, make_client, login):
    with Session(engine) as db:
        db.add(models.AudioBlob(sha256="ab" * 32, bytes=1, ext="flac", duration_s=DURATION))
        db.commit()

    def client_for(email: str):
        c = make_client()
        uid, _ = login(c, email)
        return c, uid

    ada, ada_id = client_for("ada@example.com")
    bea, bea_id = client_for("bea@example.com")
    with Session(engine) as db:
        song = models.Song(owner_id=ada_id, title="Solo Song", blob_sha256="ab" * 32,
                           recording_tuning="E standard")
        db.add(song)
        db.flush()
        for key, name, start, end, full in [
            ("whole", "Whole song", 0.0, DURATION, 1),
            ("solo", "Solo", 10.0, 50.0, 0),
            ("lick", "Lick", 20.0, 30.0, 0),
        ]:
            db.add(models.Section(
                user_id=ada_id, song_id=song.id, key=key, name=name, start_s=start, end_s=end,
                snapped="free", target_speed=100.0, full_song=full,
                counts_toward_readiness=0 if full else 1,
            ))
        db.commit()
        song_id = song.id
    return {"ada": ada, "bea": bea, "ada_id": ada_id, "bea_id": bea_id, "song": song_id,
            "engine": engine}


def rep(song, section="solo", *, id, t="2026-12-10T10:00:00Z", speed=60.0, **extra):
    body = {"id": id, "song": song, "section": section, "t": t, "speed": speed,
            "semitones": 0, "pass": True, "clean": True, "loop_s": 12.0, "source": "ui"}
    body.update(extra)
    return body


def _rows(engine, user_id=None):
    with Session(engine) as db:
        q = select(models.Rep)
        if user_id:
            q = q.where(models.Rep.user_id == user_id)
        return db.exec(q).all()


# append ---------------------------------------------------------------------


def test_post_appends_one_row(world) -> None:
    r = world["ada"].post("/api/v1/reps", json=rep(world["song"], id="a1"))
    assert r.status_code == 201, r.text
    assert r.json() == {"id": "a1", "duplicate": False}
    [row] = _rows(world["engine"])
    assert (row.id, row.user_id, row.song_id, row.section_key) == (
        "a1", world["ada_id"], world["song"], "solo")
    assert row.speed == 60.0 and row.pass_ == 1 and row.clean == 1 and row.loop_s == 12.0
    assert row.retracted == 0 and row.retracts is None


def test_reposting_the_same_id_is_a_200_no_op(world) -> None:
    ada = world["ada"]
    first = rep(world["song"], id="a1")
    assert ada.post("/api/v1/reps", json=first).status_code == 201
    again = ada.post("/api/v1/reps", json={**first, "speed": 99.0, "clean": False})
    assert again.status_code == 200
    assert again.json() == {"id": "a1", "duplicate": True}
    [row] = _rows(world["engine"])
    assert row.speed == 60.0 and row.clean == 1  # the first write stands: append-only


def test_dup_still_a_no_op_after_access_closed(world) -> None:
    """An offline client retrying after the song stopped being readable is idempotent."""
    ada, engine = world["ada"], world["engine"]
    ada.post("/api/v1/reps", json=rep(world["song"], id="a1"))
    with Session(engine) as db:
        song = db.get(models.Song, world["song"])
        song.deleted_at = models.now_iso()
        db.add(song)
        db.commit()
    assert ada.post("/api/v1/reps", json=rep(world["song"], id="a1")).status_code == 200
    assert ada.post("/api/v1/reps", json=rep(world["song"], id="a2")).status_code == 404


def test_someone_elses_rep_id_is_409_and_leaks_nothing(world) -> None:
    ada, bea = world["ada"], world["bea"]
    ada.post("/api/v1/reps", json=rep(world["song"], id="shared-id"))
    _share(world)
    r = bea.post("/api/v1/reps", json=rep(world["song"], "whole", id="shared-id"))
    assert r.status_code == 409
    assert [x.user_id for x in _rows(world["engine"])] == [world["ada_id"]]


def test_retraction_is_a_new_row_that_resolve_honours(world) -> None:
    ada, engine = world["ada"], world["engine"]
    ada.post("/api/v1/reps", json=rep(world["song"], id="a1"))
    ada.post("/api/v1/reps", json=rep(world["song"], id="a2"))
    r = ada.post("/api/v1/reps", json=rep(world["song"], id="x1", retracted=True, retracts="a1"))
    assert r.status_code == 201, r.text
    rows = _rows(engine)
    assert len(rows) == 3  # nothing deleted, nothing rewritten
    assert {x.id: x.retracted for x in rows} == {"a1": 0, "a2": 0, "x1": 1}
    reps = [domain.rep_from_row(x) for x in rows]
    assert [x.id for x in ledger.resolve(reps)] == ["a2"]
    assert ledger.totals(reps, world["song"], "solo").passes == 1


def test_retraction_without_a_target_is_400(world) -> None:
    r = world["ada"].post("/api/v1/reps", json=rep(world["song"], id="x1", retracted=True))
    assert r.status_code == 400


def test_stranger_posting_for_an_unreadable_song_is_404(world) -> None:
    r = world["bea"].post("/api/v1/reps", json=rep(world["song"], id="b1"))
    assert r.status_code == 404
    assert _rows(world["engine"]) == []


def test_unknown_song_is_404(world) -> None:
    assert world["ada"].post("/api/v1/reps", json=rep("nope", id="a1")).status_code == 404


def test_unknown_section_key_is_404_but_a_ledger_key_survives_section_deletion(world) -> None:
    ada, song = world["ada"], world["song"]
    assert ada.post("/api/v1/reps", json=rep(song, "ghost", id="a1")).status_code == 404
    ada.post("/api/v1/reps", json=rep(song, "lick", id="a2"))
    assert ada.delete(f"/api/v1/songs/{song}/sections/lick").status_code == 200
    assert ada.post("/api/v1/reps", json=rep(song, "lick", id="a3")).status_code == 201


def test_signed_out_is_401(world, make_client) -> None:
    assert make_client().post("/api/v1/reps", json=rep(world["song"], id="a1")).status_code == 401


@pytest.mark.parametrize("patch", [
    {"speed": 0}, {"speed": -5}, {"speed": 1000}, {"semitones": 99}, {"loop_s": -1.0},
    {"source": "telepathy"}, {"t": "yesterday"}, {"t": "2026-12-10T10:00:00"},  # naive
])
def test_bad_values_are_400(world, patch) -> None:
    r = world["ada"].post("/api/v1/reps", json=rep(world["song"], id="a1", **patch))
    assert r.status_code == 400, r.text
    assert _rows(world["engine"]) == []


def test_missing_id_is_rejected(world) -> None:
    body = rep(world["song"], id="a1")
    del body["id"]
    assert world["ada"].post("/api/v1/reps", json=body).status_code == 422


def test_t_defaults_to_now_and_passed_alias_is_accepted(world) -> None:
    body = rep(world["song"], id="a1")
    del body["t"]
    del body["pass"]
    body["passed"] = True
    assert world["ada"].post("/api/v1/reps", json=body).status_code == 201
    [row] = _rows(world["engine"])
    assert row.pass_ == 1
    assert datetime.fromisoformat(row.t.replace("Z", "+00:00")).tzinfo is not None


def test_setlist_id_is_kept_for_a_member_and_nulled_otherwise(world) -> None:
    ada, engine = world["ada"], world["engine"]
    with Session(engine) as db:
        mine = models.Setlist(owner_id=world["ada_id"], name="Mine")
        theirs = models.Setlist(owner_id=world["bea_id"], name="Theirs")
        db.add(mine)
        db.add(theirs)
        db.flush()
        db.add(models.SetlistMember(setlist_id=mine.id, user_id=world["ada_id"], role="owner"))
        db.add(models.SetlistMember(setlist_id=theirs.id, user_id=world["bea_id"], role="owner"))
        db.commit()
        mine_id, theirs_id = mine.id, theirs.id
    ada.post("/api/v1/reps", json=rep(world["song"], id="a1", setlist=mine_id))
    ada.post("/api/v1/reps", json=rep(world["song"], id="a2", setlist=theirs_id))
    ada.post("/api/v1/reps", json=rep(world["song"], id="a3", setlist="gone"))
    got = {x.id: x.setlist_id for x in _rows(engine)}
    assert got == {"a1": mine_id, "a2": None, "a3": None}


# progress -------------------------------------------------------------------


def _share(world) -> None:
    with Session(world["engine"]) as db:
        sl = models.Setlist(owner_id=world["ada_id"], name="Gig")
        db.add(sl)
        db.flush()
        db.add(models.SetlistMember(setlist_id=sl.id, user_id=world["ada_id"], role="owner"))
        db.add(models.SetlistMember(setlist_id=sl.id, user_id=world["bea_id"], role="member"))
        db.add(models.SetlistEntry(setlist_id=sl.id, song_id=world["song"], position=0,
                                   added_by=world["ada_id"]))
        db.commit()


#: A fixture ledger: solo climbs to 70, one 70 is retracted; a drill; whole-song reps;
#: an unclean pass; and one rep older than the 7-day window.
SPECS = [
    dict(id="r01", section="solo", t="2026-12-01T10:00:00Z", speed=60.0),
    dict(id="r02", section="solo", t="2026-12-01T10:05:00Z", speed=60.0),
    dict(id="r03", section="solo", t="2026-12-01T10:10:00Z", speed=60.0),
    dict(id="r04", section="solo", t="2026-12-18T10:00:00Z", speed=70.0),
    dict(id="r05", section="solo", t="2026-12-18T10:05:00Z", speed=70.0),
    dict(id="r06", section="solo", t="2026-12-18T10:10:00Z", speed=70.0),
    dict(id="x07", section="solo", t="2026-12-18T10:11:00Z", speed=70.0,
         retracted=True, retracts="r06"),
    dict(id="r08", section="solo", t="2026-12-19T09:00:00Z", speed=80.0, clean=False),
    dict(id="r09", section="lick", t="2026-12-19T09:30:00Z", speed=100.0),
    dict(id="r10", section="lick", t="2026-12-19T09:31:00Z", speed=100.0),
    dict(id="r11", section="lick", t="2026-12-19T09:32:00Z", speed=100.0),
    dict(id="r12", section="whole", t="2026-12-20T20:00:00Z", speed=90.0, loop_s=200.0),
]


class _Repo:
    def __init__(self, path: Path) -> None:
        self.path = path

    def ledger_path(self) -> Path:
        return self.path


def _file_ledger(tmp_path, song_id) -> list[ledger.Rep]:
    """The same reps the way the local tool keeps them: appended to a JSONL, read back."""
    repo = _Repo(tmp_path / "practice" / "reps.jsonl")
    for spec in SPECS:
        body = rep(song_id, **spec)
        ledger.append(repo, ledger.Rep(
            id=body["id"], t=body["t"], song=song_id, section=body["section"],
            speed=body["speed"], semitones=0, passed=True, clean=body["clean"],
            loop_s=body["loop_s"], setlist=None, source="ui",
            retracted=body.get("retracted", False), retracts=body.get("retracts")))
    return list(ledger.read(repo))


def _file_song(song_id) -> manifest.Song:
    """A manifest.Song built by hand, not through the DB adapter."""
    def sec(key, name, start, end, full=False):
        return manifest.Section(
            id=key, name=name, start_s=start, end_s=end, snapped="free", target_speed=100.0,
            counts_toward_readiness=not full, full_song=full)

    return manifest.Song(
        slug=song_id, title="Solo Song", artist="",
        recording=manifest.Recording(file="", sha256="ab" * 32, duration_s=DURATION,
                                     tuning="E standard"),
        sections=[sec("whole", "Whole song", 0.0, DURATION, True),
                  sec("solo", "Solo", 10.0, 50.0), sec("lick", "Lick", 20.0, 30.0)],
    )


def _post_all(world) -> None:
    for spec in SPECS:
        r = world["ada"].post("/api/v1/reps", json=rep(world["song"], **spec))
        assert r.status_code == 201, (spec, r.text)


def _expected(result: practice.Progress) -> dict:
    """`practice.Progress` flattened independently of the router's serializer."""
    return {
        "readiness_series": [[d.isoformat(), v] for d, v in result.readiness_series],
        "totals": [result.totals.passes, result.totals.cleans, result.totals.minutes],
        "week": [result.week.passes, result.week.cleans, result.week.minutes],
        "rungs_gained": result.rungs_gained,
        "sections": {
            s.id: dict(reps=s.reps, cleans=s.cleans, minutes=s.minutes,
                       best_sustained=s.best_sustained, reached=s.reached,
                       last_speed=s.last_speed, cold=s.cold,
                       last_practised=None if s.last_practised is None
                       else s.last_practised.isoformat(),
                       days_since=s.days_since,
                       series=[[d.isoformat(), v] for d, v in s.series])
            for s in result.sections
        },
    }


def _got(body: dict) -> dict:
    return {
        "readiness_series": body["readiness_series"],
        "totals": [body["totals"]["passes"], body["totals"]["cleans"], body["totals"]["minutes"]],
        "week": [body["week"]["passes"], body["week"]["cleans"], body["week"]["minutes"]],
        "rungs_gained": body["rungs_gained"],
        "sections": {
            s["id"]: {k: s[k] for k in (
                "reps", "cleans", "minutes", "best_sustained", "reached", "last_speed", "cold",
                "last_practised", "days_since", "series")}
            for s in body["sections"]
        },
    }


def test_progress_equals_practice_progress_over_the_jsonl_ledger(
    world, tmp_path, monkeypatch
) -> None:
    """THE equivalence: the same reps via the DB and via reps.jsonl give identical numbers."""
    monkeypatch.setattr(practice, "_utcnow", lambda: NOW)
    _post_all(world)
    body = world["ada"].get(f"/api/v1/songs/{world['song']}/progress?weeks=4").json()

    song = _file_song(world["song"])
    file_reps = _file_ledger(tmp_path, world["song"])
    expected = practice.progress(song, file_reps, now=NOW, weeks=4)
    assert _got(body) == _expected(expected)

    # Not vacuous: the retraction and the unclean pass really moved the numbers.
    by_id = {s["id"]: s for s in body["sections"]}
    assert by_id["solo"]["best_sustained"] == 60.0  # r06 retracted: only two clean at 70
    assert by_id["solo"]["reps"] == 6 and by_id["solo"]["cleans"] == 5
    assert by_id["lick"]["best_sustained"] == 100.0 and by_id["lick"]["reached"] == 1.0
    assert body["totals"]["passes"] == 10  # 12 posted - 1 retraction row - 1 retracted rep

    # And the headline readiness equals practice.song_readiness over the file ledger.
    want = practice.song_readiness(song, file_reps, song.practice)
    assert body["readiness"]["ratio"] == want.ratio
    assert [(i["start_s"], i["end_s"], i["span_id"], i["reached"])
            for i in body["readiness"]["intervals"]] == [
        (i.start_s, i.end_s, i.span_id, i.reached) for i in want.intervals]
    assert body["readiness"]["ratio"] == body["readiness_series"][-1][1]


def test_progress_payload_has_the_old_server_keys(world, monkeypatch) -> None:
    monkeypatch.setattr(practice, "_utcnow", lambda: NOW)
    body = world["ada"].get(f"/api/v1/songs/{world['song']}/progress").json()
    assert {"slug", "title", "artist", "weeks", "readiness_series", "totals", "week",
            "rungs_gained", "sections"} <= set(body)
    assert body["weeks"] == practice.PROGRESS_WEEKS
    assert body["slug"] == world["song"]
    assert {"id", "name", "target_speed", "reps", "cleans", "minutes", "best_sustained",
            "reached", "last_speed", "last_practised", "days_since", "cold",
            "series"} <= set(body["sections"][0])


def test_progress_weeks_parsing(world, monkeypatch) -> None:
    monkeypatch.setattr(practice, "_utcnow", lambda: NOW)
    ada, song = world["ada"], world["song"]
    get = lambda q: ada.get(f"/api/v1/songs/{song}/progress{q}").json()["weeks"]  # noqa: E731
    assert get("?weeks=8") == 8
    assert get("?weeks=banana") == practice.PROGRESS_WEEKS
    assert get("?weeks=inf") == practice.PROGRESS_WEEKS
    assert get("?weeks=999999999") == 520
    assert get("?weeks=all") == practice.PROGRESS_WEEKS  # no reps yet: the default axis
    _post_all(world)
    assert get("?weeks=all") == 3  # oldest rep is 20 days before NOW -> ceil(20/7)


def test_reps_are_private_even_on_a_shared_song(world, monkeypatch) -> None:
    monkeypatch.setattr(practice, "_utcnow", lambda: NOW)
    _post_all(world)
    _share(world)
    bea, song = world["bea"], world["song"]
    body = bea.get(f"/api/v1/songs/{song}/progress?weeks=4").json()
    assert body["totals"] == {"passes": 0, "cleans": 0, "minutes": 0.0}
    assert body["sections"] == []  # Bea has no sections of her own yet, and no reps
    # Bea cannot append to a key she does not have, even though Ada's ledger has it.
    assert bea.post("/api/v1/reps", json=rep(song, "solo", id="b1")).status_code == 404


def test_progress_for_a_stranger_is_404(world) -> None:
    assert world["bea"].get(f"/api/v1/songs/{world['song']}/progress").status_code == 404


def test_progress_ignores_other_songs_and_other_users(world, monkeypatch) -> None:
    monkeypatch.setattr(practice, "_utcnow", lambda: NOW)
    engine = world["engine"]
    with Session(engine) as db:
        other = models.Song(owner_id=world["ada_id"], title="Other")
        db.add(other)
        db.flush()
        db.add(models.Section(user_id=world["ada_id"], song_id=other.id, key="solo", name="s",
                              start_s=1.0, end_s=2.0, target_speed=100.0))
        db.commit()
        other_id = other.id
    _post_all(world)
    assert world["ada"].post("/api/v1/reps", json=rep(other_id, id="o1")).status_code == 201
    body = world["ada"].get(f"/api/v1/songs/{world['song']}/progress?weeks=4").json()
    assert body["totals"]["passes"] == 10


# "go back to" (2026-12-22) -------------------------------------------------------------------


def _go_back(world, speed, *, id="rw1", t="2026-12-11T10:00:00Z", **extra):
    body = rep(world["song"], id=id, t=t, speed=speed, rewind_to=speed,
               **{"pass": False, "clean": False, "loop_s": 0.0, **extra})
    return world["ada"].post("/api/v1/reps", json=body)


def _solo(world):
    sections = world["ada"].get(f"/api/v1/songs/{world['song']}").json()["sections"]
    return next(s for s in sections if s["id"] == "solo")


def test_go_back_is_one_appended_row_that_the_ladder_honours(world) -> None:
    """A solo climbed 50% -> 100%, wrongly marked done; go back to 70%. Earned 50-65% stay
    earned, so it resumes at 70%; up to speed drops to 65%; nothing is deleted."""
    ada, n = world["ada"], iter(range(100))
    for speed in (50.0, 55.0, 60.0, 65.0, 70.0, 80.0, 90.0, 100.0):
        for _ in range(3):
            ada.post("/api/v1/reps", json=rep(world["song"], id=f"r{next(n)}", speed=speed))
    assert _solo(world)["reached"] == 1.0
    r = _go_back(world, 70.0)
    assert r.status_code == 201, r.text
    rows = _rows(world["engine"])
    assert len(rows) == 25
    [mark] = [x for x in rows if x.id == "rw1"]
    assert (mark.rewind_to, mark.speed, mark.pass_, mark.clean, mark.loop_s) == (
        70.0, 70.0, 0, 0, 0.0)
    solo = _solo(world)
    assert (solo["reached"], solo["starting_speed_pct"], solo["clean_at_speed"]) == (0.65, 70.0, 0)
    reps = [domain.rep_from_row(x) for x in rows]
    assert ledger.totals(reps, world["song"], "solo").passes == 24, "history keeps every rep"


def test_go_back_lands_on_the_chosen_speed_even_over_unearned_speeds_below_it(world) -> None:
    ada = world["ada"]
    for i in range(3):
        ada.post("/api/v1/reps", json=rep(world["song"], id=f"r{i}", speed=100.0))
    _go_back(world, 75.0)
    solo = _solo(world)
    assert (solo["starting_speed_pct"], solo["reached"]) == (75.0, 0.0)


def test_go_back_with_auto_speed_up_off_resumes_at_the_chosen_speed(world) -> None:
    ada = world["ada"]
    defaults = ada.get("/api/v1/me/settings").json()["defaults"]
    ada.put("/api/v1/me/settings", json={"defaults": {**defaults, "auto_advance": False}})
    for i in range(3):
        ada.post("/api/v1/reps", json=rep(world["song"], id=f"r{i}", speed=100.0))
    _go_back(world, 70.0)
    assert (_solo(world)["starting_speed_pct"], _solo(world)["clean_at_speed"]) == (70.0, 0)
    ada.post("/api/v1/reps", json=rep(world["song"], id="later", t="2026-12-12T10:00:00Z",
                                       speed=75.0, clean=False))
    assert _solo(world)["starting_speed_pct"] == 75.0, "then wherever I last played"


def test_go_back_must_not_also_be_a_pass_a_clean_rep_or_a_retraction(world) -> None:
    as_rep = ({"pass": True}, {"clean": True}, {"retracted": True, "retracts": "x"})
    for i, extra in enumerate(as_rep):
        assert _go_back(world, 70.0, id=f"bad{i}", **extra).status_code == 400, extra
    body = rep(world["song"], id="bad9", speed=60.0, rewind_to=70.0,
               **{"pass": False, "clean": False, "loop_s": 0.0})
    assert world["ada"].post("/api/v1/reps", json=body).status_code == 400, "speed is the mark"
    assert _rows(world["engine"]) == []


def test_go_back_is_exported_in_the_ledger_format(world) -> None:
    _go_back(world, 70.0)
    files = world["ada"].get("/api/v1/export")
    assert files.status_code == 200
    import io
    import zipfile
    with zipfile.ZipFile(io.BytesIO(files.content)) as z:
        name = next(n for n in z.namelist() if n.endswith("practice/reps.jsonl"))
        line = z.read(name).decode().strip()
    assert '"rewind_to":70.0' in line and '"pass":false' in line
