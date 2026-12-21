"""docs/09 task 6.1: `POST /import/song`, `/import/setlist`, `/import/reps` and
`GET /import/summary` (CLI bearer, idempotent).

Everything runs against the generated fixture repo (`migration_fixture.py`) and a TestClient
server; nothing reads the owner's real data.
"""

from __future__ import annotations

import hashlib
import json

import pytest
from migration_fixture import build_repo, wav_probe
from sqlmodel import Session, func, select

from woodshed import ledger
from woodshed.hosted import domain
from woodshed.hosted.db import models
from woodshed.manifest import load_setlist, load_song

IMPORT = "/api/v1/import"


@pytest.fixture
def repo(tmp_path):
    return build_repo(tmp_path / "repo")


@pytest.fixture
def server(make_client, login):
    client = make_client(probe=wav_probe)
    uid, token = login(client, kind="cli")
    return client, uid, {"Authorization": f"Bearer {token}"}


def song_body(repo, slug):
    return {"song": load_song(repo.song_dir(slug) / "song.yaml").model_dump(mode="json")}


def post_song(server, repo, slug, *, audio=True, body=None):
    client, _, auth = server
    body = body or song_body(repo, slug)
    if not audio:
        return client.post(f"{IMPORT}/song", json=body, headers=auth)
    path = repo.song_dir(slug) / body["song"]["recording"]["file"]
    with open(path, "rb") as fh:
        return client.post(f"{IMPORT}/song", data={"meta": json.dumps(body)},
                           files={"file": (path.name, fh, "audio/wav")}, headers=auth)


def count(engine, model, *where) -> int:
    with Session(engine) as db:
        return db.exec(select(func.count()).select_from(model).where(*where)).one()


def ledger_dicts(repo):
    return [ledger._rep_to_dict(r) for r in ledger.read(repo)]


def post_reps(server, reps, setlist_ids=None):
    client, _, auth = server
    return client.post(f"{IMPORT}/reps", json={"reps": reps, "setlist_ids": setlist_ids or {}},
                       headers=auth)


# auth ------------------------------------------------------------------------------------


def test_import_needs_a_cli_bearer_session(make_client, login, repo) -> None:
    client = make_client(probe=wav_probe)
    body = song_body(repo, "beta")
    assert client.post(f"{IMPORT}/song", json=body).status_code == 401
    login(client)  # a browser cookie is not a bearer token
    assert client.post(f"{IMPORT}/song", json=body).status_code == 401
    _, agent = login(client, kind="agent")
    r = client.post(f"{IMPORT}/song", json=body, headers={"Authorization": f"Bearer {agent}"})
    assert r.status_code == 401
    assert client.get(f"{IMPORT}/summary").status_code == 401


# songs -----------------------------------------------------------------------------------


def test_metadata_only_import_makes_a_needs_audio_song_with_the_declarations(
    server, repo, engine
) -> None:
    r = post_song(server, repo, "alpha", audio=False)
    assert r.status_code == 201, r.text
    got = r.json()
    assert got["created"] is True and got["needs_audio"] is True
    assert got["legacy_slug"] == "alpha"
    with Session(engine) as db:
        song = db.get(models.Song, got["id"])
        assert song.owner_id == server[1] and song.blob_sha256 is None
        assert song.legacy_slug == "alpha" and song.deleted_at is None
        assert (song.title, song.artist, song.album) == ("Alpha Song", "The Fixtures",
                                                         "Test Pressing")
        assert (song.recording_tuning, song.spotify_id, song.source_note) == (
            "E standard", "sp-alpha", "generated")
        assert (song.tempo_bpm, song.tempo_source, song.grid_offset_s, song.time_signature,
                song.tempo_confidence) == (120.0, "tapped", 0.25, "4/4", 0.8)
        assert (song.loudness_lufs, song.loudness_peak_dbfs, song.loudness_source) == (
            -14.5, -1.25, "measured")
        sections = {s.key: s for s in db.exec(select(models.Section))}
        # Original ids are the keys, and positions are the SOURCE seconds of the YAML.
        assert set(sections) == {"whole-song", "solo", "lick"}
        assert (sections["solo"].start_s, sections["solo"].end_s) == (1.0, 4.0)
        assert sections["solo"].user_id == server[1] and sections["solo"].snapped == "beat"
        assert sections["solo"].notes == "watch the bend" and sections["solo"].target_speed == 90.0
        assert sections["lick"].start_speed == 60.0 and sections["lick"].ladder_step == 20.0
        assert sections["lick"].reps_to_advance == 1 and sections["lick"].lead_in_beats == 1
        assert sections["whole-song"].full_song == 1
        assert sections["whole-song"].counts_toward_readiness == 0
        cues = sorted(db.exec(select(models.Cue)), key=lambda c: c.at_s)
        assert [(c.driver, c.at_s, json.loads(c.payload_json)) for c in cues] == [
            ("gx100", 0.5, {"patch": "U01-1"}), ("gx100", 3.5, {"patch": "U02-3"})]
        settings = db.get(models.UserSongSettings, (server[1], song.id))
        assert json.loads(settings.practice_json) == {
            "start_speed": 40.0, "ladder_step": 10.0, "reps_to_advance": 2,
            "pre_roll_beats": 2.0, "pre_roll_every_pass": True, "loop_crossfade_ms": 5.0}


def test_audio_is_stored_byte_for_byte_and_keeps_the_yaml_sha(server, repo, engine,
                                                              tmp_path) -> None:
    yaml_sha = load_song(repo.song_dir("alpha") / "song.yaml").recording.sha256
    original = (repo.song_dir("alpha") / "audio" / "alpha.wav").read_bytes()
    assert hashlib.sha256(original).hexdigest() == yaml_sha
    r = post_song(server, repo, "alpha")
    assert r.status_code == 201, r.text
    assert r.json()["needs_audio"] is False and r.json()["blob_sha8"] == yaml_sha[:8]
    stored = tmp_path / "blobs" / yaml_sha[:2] / yaml_sha
    assert stored.read_bytes() == original
    with Session(engine) as db:
        assert db.get(models.Song, r.json()["id"]).blob_sha256 == yaml_sha
        blob = db.get(models.AudioBlob, yaml_sha)
        assert blob.bytes == len(original) and blob.duration_s == pytest.approx(6.0, abs=0.01)
    assert not list((tmp_path / "tmp").glob("*"))


def test_a_hash_that_differs_from_the_yaml_stops_and_stores_nothing(
    server, repo, engine, tmp_path
) -> None:
    body = song_body(repo, "alpha")
    body["song"]["recording"]["sha256"] = "0" * 64  # the yaml says one thing, the bytes another
    r = post_song(server, repo, "alpha", body=body)
    assert r.status_code == 409, r.text
    err = r.json()
    assert err["error"] == "sha_mismatch" and err["slug"] == "alpha"
    assert err["expected"] == "0" * 64 and len(err["got"]) == 64
    assert count(engine, models.Song) == 0 and count(engine, models.AudioBlob) == 0
    assert not (tmp_path / "blobs").exists() or not list((tmp_path / "blobs").rglob("*.*"))
    assert not list((tmp_path / "tmp").glob("*"))


def test_rerunning_a_song_import_changes_no_counts(server, repo, engine) -> None:
    first = post_song(server, repo, "alpha")
    again = post_song(server, repo, "alpha")
    meta_only = post_song(server, repo, "alpha", audio=False)
    assert first.status_code == 201
    assert again.status_code == 200 and meta_only.status_code == 200
    assert again.json()["created"] is False and again.json()["id"] == first.json()["id"]
    assert meta_only.json()["needs_audio"] is False  # the audio is already there
    assert meta_only.json()["audio_matches"] is True
    assert count(engine, models.Song) == 1 and count(engine, models.AudioBlob) == 1
    assert count(engine, models.Section) == 3 and count(engine, models.Cue) == 2
    assert count(engine, models.UserSongSettings) == 1


def test_a_rerun_never_overwrites_what_was_edited_on_the_server(server, repo, engine) -> None:
    sid = post_song(server, repo, "alpha").json()["id"]
    with Session(engine) as db:
        song = db.get(models.Song, sid)
        song.title = "Renamed Online"
        song.tempo_bpm = 99.0
        solo = db.exec(select(models.Section).where(models.Section.key == "solo")).one()
        solo.end_s = 3.5
        db.add(song)
        db.add(solo)
        db.commit()
    assert post_song(server, repo, "alpha").status_code == 200
    with Session(engine) as db:
        song = db.get(models.Song, sid)
        assert (song.title, song.tempo_bpm) == ("Renamed Online", 99.0)
        solo = db.exec(select(models.Section).where(models.Section.key == "solo")).one()
        assert solo.end_s == 3.5


def test_importing_audio_that_differs_from_the_bound_blob_is_refused(
    server, repo, engine
) -> None:
    post_song(server, repo, "alpha")
    body = song_body(repo, "alpha")
    other = (repo.song_dir("beta") / "audio" / "beta.wav")
    body["song"]["recording"]["sha256"] = hashlib.sha256(other.read_bytes()).hexdigest()
    with open(other, "rb") as fh:
        r = server[0].post(f"{IMPORT}/song", data={"meta": json.dumps(body)},
                           files={"file": ("beta.wav", fh, "audio/wav")}, headers=server[2])
    assert r.status_code == 409 and r.json()["error"] == "audio_differs"
    assert count(engine, models.Song) == 1


def test_a_song_with_no_audio_on_disk_imports_as_needs_audio(server, repo, engine) -> None:
    r = post_song(server, repo, "gamma", audio=False)
    assert r.status_code == 201 and r.json()["needs_audio"] is True
    with Session(engine) as db:
        song = db.get(models.Song, r.json()["id"])
        assert song.blob_sha256 is None and song.deleted_at is None
        assert not list(db.exec(select(models.Section)))  # gamma declares none


def test_imported_songs_belong_to_the_importing_user_only(make_client, login, repo,
                                                          engine) -> None:
    ada = make_client(probe=wav_probe)
    _, tok_a = login(ada, "ada@example.com", kind="cli")
    bea = make_client(probe=wav_probe)
    _, tok_b = login(bea, "bea@example.com", kind="cli")
    for client, tok in ((ada, tok_a), (bea, tok_b)):
        r = client.post(f"{IMPORT}/song", json=song_body(repo, "beta"),
                        headers={"Authorization": f"Bearer {tok}"})
        assert r.status_code == 201, r.text
    assert count(engine, models.Song) == 2  # (owner, legacy_slug) keys each user's own copy
    assert count(engine, models.Section) == 2


# setlists ----------------------------------------------------------------------------------


def post_setlist(server, repo, slug="gig"):
    sl = load_setlist(repo.setlists_dir / f"{slug}.yaml")
    return server[0].post(f"{IMPORT}/setlist", headers=server[2],
                          json={"slug": slug, "setlist": sl.model_dump(mode="json")})


def test_setlist_import_keeps_order_shifts_and_is_idempotent(server, repo, engine) -> None:
    ids = {s: post_song(server, repo, s, audio=False).json()["id"]
           for s in ("alpha", "beta", "gamma")}
    r = post_setlist(server, repo)
    assert r.status_code == 201, r.text
    assert r.json()["created"] is True and r.json()["skipped"] == []
    sid = r.json()["id"]
    with Session(engine) as db:
        sl = db.get(models.Setlist, sid)
        assert (sl.name, sl.tuning, sl.venue, sl.notes, sl.owner_id) == (
            "Gig", "Eb standard", "The Shed", "bring the long cable", server[1])
        assert db.get(models.SetlistMember, (sid, server[1])).role == "owner"
        entries = list(db.exec(select(models.SetlistEntry).order_by(models.SetlistEntry.position)))
        assert [(e.song_id, e.position, e.default_shift) for e in entries] == [
            (ids["alpha"], 0, -1), (ids["beta"], 1, None), (ids["gamma"], 2, 0)]
    again = post_setlist(server, repo)
    assert again.status_code == 200 and again.json()["id"] == sid
    assert again.json()["created"] is False
    assert count(engine, models.Setlist) == 1 and count(engine, models.SetlistEntry) == 3


def test_a_setlist_entry_with_no_song_is_skipped_and_named(server, repo, engine) -> None:
    post_song(server, repo, "alpha", audio=False)
    r = post_setlist(server, repo)  # beta and gamma were never imported
    assert r.status_code == 201
    assert sorted(r.json()["skipped"]) == ["beta", "gamma"]
    assert count(engine, models.SetlistEntry) == 1


# reps --------------------------------------------------------------------------------------


def test_reps_import_keeps_ids_and_a_rerun_changes_nothing(server, repo, engine) -> None:
    for slug in ("alpha", "beta"):
        post_song(server, repo, slug, audio=False)
    reps = ledger_dicts(repo)
    first = post_reps(server, reps)
    assert first.status_code == 200, first.text
    assert first.json()["received"] == len(reps) == first.json()["inserted"]
    assert first.json()["duplicates"] == 0 and first.json()["conflicts"] == []
    with Session(engine) as db:
        rows = db.exec(select(models.Rep)).all()
    assert {r.id for r in rows} == {r["id"] for r in reps}
    assert all(r.user_id == server[1] for r in rows)
    again = post_reps(server, reps)
    assert again.json()["inserted"] == 0 and again.json()["duplicates"] == len(reps)
    assert count(engine, models.Rep) == len(reps)


def test_an_unknown_slug_becomes_a_tombstone_and_no_line_is_dropped(server, repo, engine) -> None:
    post_song(server, repo, "alpha", audio=False)
    reps = ledger_dicts(repo)
    lost = [r for r in reps if r["song"] == "lost-song"]
    r = post_reps(server, reps)
    assert sorted(r.json()["tombstones"]) == ["beta", "lost-song"]  # beta was never imported
    assert count(engine, models.Rep) == len(reps)
    with Session(engine) as db:
        tomb = db.exec(select(models.Song).where(models.Song.legacy_slug == "lost-song")).one()
        assert tomb.owner_id == server[1] and tomb.deleted_at is not None
        assert tomb.blob_sha256 is None and tomb.source_note.startswith("tombstone")
        assert tomb.title == "lost-song"
        kept = db.exec(select(models.Rep).where(models.Rep.song_id == tomb.id)).all()
        assert sorted(x.id for x in kept) == sorted(x["id"] for x in lost)
    # a second pass finds the tombstone again instead of making another
    post_reps(server, reps)
    assert count(engine, models.Song, models.Song.legacy_slug == "lost-song") == 1


def test_retractions_are_preserved_and_resolve_the_same_way(server, repo, engine) -> None:
    for slug in ("alpha", "beta"):
        post_song(server, repo, slug, audio=False)
    reps = ledger_dicts(repo)
    post_reps(server, reps)
    with Session(engine) as db:
        rows = {r.id: r for r in db.exec(select(models.Rep))}
        hosted = [domain.rep_from_row(r) for r in db.exec(select(models.Rep))]
    assert rows["retract-1"].retracted == 1 and rows["retract-1"].retracts == "solo-70-oops"
    assert rows["solo-70-oops"].retracted == 0  # the original row is never touched
    local = list(ledger.read(repo))
    assert {r.id for r in ledger.resolve(hosted)} == {r.id for r in ledger.resolve(local)}
    assert "solo-70-oops" not in {r.id for r in ledger.resolve(hosted)}  # not vacuous


def test_a_rep_keeps_every_field_exactly(server, repo, engine) -> None:
    post_song(server, repo, "alpha", audio=False)
    reps = [r for r in ledger_dicts(repo) if r["song"] == "alpha"]
    post_reps(server, reps)
    with Session(engine) as db:
        got = {r.id: domain.rep_from_row(r) for r in db.exec(select(models.Rep))}
    for want in ledger.read(repo):
        if want.song != "alpha":
            continue
        have = got[want.id]
        # `song` is the hosted id (the adapter's rule); everything else is untouched.
        assert have.song != want.song
        assert (have.t, have.section, have.speed, have.semitones, have.passed, have.clean,
                have.loop_s, have.source, have.retracted, have.retracts) == (
            want.t, want.section, want.speed, want.semitones, want.passed, want.clean,
            want.loop_s, want.source, want.retracted, want.retracts)


def test_import_does_not_apply_the_live_posting_limits(server, repo, engine) -> None:
    """`POST /reps` refuses speed 0 and an unknown source; an archive line is never refused."""
    post_song(server, repo, "alpha", audio=False)
    odd = {"id": "odd-1", "t": "2026-01-01T00:00:00Z", "song": "alpha", "section": "no-such-key",
           "speed": 0.0, "semitones": 0, "pass": False, "clean": False, "loop_s": 0.0,
           "setlist": None, "source": "legacy"}
    r = post_reps(server, [odd])
    assert r.json()["inserted"] == 1, r.text


def test_a_rep_id_that_belongs_to_another_user_is_a_reported_conflict(
    make_client, login, repo, engine
) -> None:
    ada = make_client(probe=wav_probe)
    _, tok_a = login(ada, "ada@example.com", kind="cli")
    bea = make_client(probe=wav_probe)
    _, tok_b = login(bea, "bea@example.com", kind="cli")
    reps = ledger_dicts(repo)[:3]
    for client, tok in ((ada, tok_a), (bea, tok_b)):
        client.post(f"{IMPORT}/song", json=song_body(repo, "alpha"),
                    headers={"Authorization": f"Bearer {tok}"})
    def send(client, tok):
        return client.post(f"{IMPORT}/reps", json={"reps": reps},
                           headers={"Authorization": f"Bearer {tok}"})

    ra, rb = send(ada, tok_a), send(bea, tok_b)
    assert ra.json()["inserted"] == 3
    assert rb.json()["inserted"] == 0 and sorted(rb.json()["conflicts"]) == sorted(
        r["id"] for r in reps)
    assert count(engine, models.Rep) == 3  # nothing of Ada's was touched or leaked


def test_importing_the_song_later_revives_the_tombstone_with_its_reps(
    server, repo, engine
) -> None:
    post_reps(server, [r for r in ledger_dicts(repo) if r["song"] == "beta"])
    with Session(engine) as db:
        tomb = db.exec(select(models.Song)).one()
        tomb_id = tomb.id
        assert tomb.deleted_at is not None
    r = post_song(server, repo, "beta")
    assert r.status_code == 200 and r.json()["id"] == tomb_id and r.json()["needs_audio"] is False
    with Session(engine) as db:
        song = db.get(models.Song, tomb_id)
        assert song.deleted_at is None and song.title == "Beta Song"
        assert song.blob_sha256 is not None and not song.source_note
        assert db.exec(select(func.count()).select_from(models.Rep).where(
            models.Rep.song_id == tomb_id)).one() == 5


def test_a_song_the_user_deleted_on_the_server_is_not_revived(server, repo, engine) -> None:
    sid = post_song(server, repo, "beta").json()["id"]
    with Session(engine) as db:
        song = db.get(models.Song, sid)
        song.deleted_at = models.now_iso()
        db.add(song)
        db.commit()
    assert post_song(server, repo, "beta").status_code == 200
    with Session(engine) as db:
        assert db.get(models.Song, sid).deleted_at is not None


def test_setlist_ids_map_the_local_setlist_slug_onto_the_hosted_setlist(
    server, repo, engine
) -> None:
    for slug in ("alpha", "beta", "gamma"):
        post_song(server, repo, slug, audio=False)
    setlist_id = post_setlist(server, repo).json()["id"]
    reps = ledger_dicts(repo)
    assert any(r["setlist"] == "gig" for r in reps)
    post_reps(server, reps, {"gig": setlist_id, "stranger": "not-mine"})
    with Session(engine) as db:
        tagged = {r.id: r.setlist_id for r in db.exec(select(models.Rep))}
    assert {tagged[r["id"]] for r in reps if r["setlist"] == "gig"} == {setlist_id}
    assert {tagged[r["id"]] for r in reps if r["setlist"] is None} == {None}


def test_a_setlist_id_that_is_not_mine_is_dropped_not_stored(server, repo, engine,
                                                             make_client, login) -> None:
    other = make_client(probe=wav_probe)
    other_uid, _ = login(other, "bea@example.com")
    with Session(engine) as db:
        theirs = models.Setlist(owner_id=other_uid, name="Theirs")
        db.add(theirs)
        db.commit()
        theirs_id = theirs.id
    post_song(server, repo, "alpha", audio=False)
    reps = [r for r in ledger_dicts(repo) if r["setlist"] == "gig"][:2]
    post_reps(server, reps, {"gig": theirs_id})
    with Session(engine) as db:
        assert {r.setlist_id for r in db.exec(select(models.Rep))} == {None}


def test_bad_rep_payloads_are_400s(server, repo) -> None:
    client, _, auth = server
    assert client.post(f"{IMPORT}/reps", json={"reps": [{"id": "x"}]}, headers=auth
                       ).status_code in (400, 422)
    big = [{"id": f"r{i}", "t": "2026-01-01T00:00:00Z", "song": "s", "section": "k",
            "speed": 50.0, "semitones": 0, "pass": True, "clean": True, "loop_s": 1.0,
            "source": "ui"} for i in range(1001)]
    assert client.post(f"{IMPORT}/reps", json={"reps": big}, headers=auth).status_code == 400


# summary -----------------------------------------------------------------------------------


def test_summary_reports_what_the_server_would_serve(server, repo) -> None:
    for slug in ("alpha", "beta", "gamma"):
        post_song(server, repo, slug, audio=False)
    reps = ledger_dicts(repo)
    post_reps(server, reps)
    r = server[0].get(f"{IMPORT}/summary", headers=server[2])
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["reps"] == len(reps)
    assert set(body["songs"]) == {"alpha", "beta", "gamma", "lost-song"}
    alpha = body["songs"]["alpha"]
    assert alpha["reps"] == sum(1 for x in reps if x["song"] == "alpha")
    assert alpha["tombstone"] is False and body["songs"]["lost-song"]["tombstone"] is True
    assert set(alpha["sections"]) == {"whole-song", "solo", "lick"}
    assert set(alpha["sections"]["solo"]) == {"passes", "cleans", "minutes"}
    assert 0.0 <= alpha["readiness"] <= 1.0
