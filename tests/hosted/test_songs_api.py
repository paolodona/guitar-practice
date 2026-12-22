"""docs/09 task 2.4: the songs router -- list, metadata-only create, the per-user `_song`
payload, owner patch, owner soft delete. Every denial is a 404."""

from __future__ import annotations

import pytest
from sqlmodel import Session, select

from woodshed import ledger, practice
from woodshed.hosted import domain
from woodshed.hosted.db import models
from woodshed.hosted.db.models import (
    AudioBlob,
    Rep,
    Section,
    Setlist,
    SetlistEntry,
    SetlistMember,
    Song,
    UserEntryOverride,
)
from woodshed.server import WoodshedHandler

API = "/api/v1/songs"
SHA = "ab" * 32
DURATION = 200.0
T = "2026-01-01T00:00:00Z"

# Copied from the old `server.py::_song` payload (tests/test_server.py has no key-set fixture
# of its own, so this is the key set of the handler that the screens read today). The hosted
# payload must be a superset: `shift` changes shape (a number -> {value, source}) but keeps
# its key.
OLD_SONG_KEYS = {
    "slug", "title", "artist", "album", "recording", "tempo", "loudness", "loudness_gain_db",
    "practice", "shift", "setlist", "peaks_url", "demucs_available", "patch_changes",
    "readiness", "sections",
}
OLD_SECTION_KEYS = {"id", "name", "start_s", "end_s", "lane", "ancestors",
                    "starting_speed_pct", "clean_at_speed", "full_song", "target_speed"}


# fixtures ---------------------------------------------------------------------------


@pytest.fixture
def world(client, engine, login):
    """Three users (the owner Ada, member Bo, stranger Cy), one client that swaps identity."""

    class World:
        pass

    w = World()
    w.client, w.engine = client, engine
    w.ada, _ = login(client, "ada@example.com")
    w.bo, _ = login(client, "bo@example.com")
    w.cy, _ = login(client, "cy@example.com")
    w.as_ = lambda email: login(client, email)
    w.as_("ada@example.com")
    return w


def add_blob(db: Session, sha: str = SHA, duration: float | None = DURATION) -> None:
    if db.get(AudioBlob, sha) is None:
        db.add(AudioBlob(sha256=sha, bytes=10, ext="wav", duration_s=duration,
                         analysis_state="done"))


def add_song(engine, owner: str, *, title: str = "Can't Stop", sha: str | None = SHA,
             duration: float | None = DURATION, **kw) -> str:
    with Session(engine) as db:
        if sha:
            add_blob(db, sha, duration)
            db.flush()
        song = Song(owner_id=owner, title=title, blob_sha256=sha, **kw)
        db.add(song)
        db.commit()
        return song.id


def add_setlist(engine, owner: str, song_id: str | None, *, members=(), tuning=None,
                default_shift=None, name="Gig") -> tuple[str, str | None]:
    with Session(engine) as db:
        sl = Setlist(owner_id=owner, name=name, tuning=tuning)
        db.add(sl)
        db.flush()
        db.add(SetlistMember(setlist_id=sl.id, user_id=owner, role="owner"))
        for m in members:
            db.add(SetlistMember(setlist_id=sl.id, user_id=m, role="member"))
        eid = None
        if song_id:
            e = SetlistEntry(setlist_id=sl.id, song_id=song_id, position=0, added_by=owner,
                             default_shift=default_shift)
            db.add(e)
            db.flush()
            eid = e.id
        db.commit()
        return sl.id, eid


def add_section(engine, user: str, song_id: str, key: str, start: float, end: float, **kw):
    with Session(engine) as db:
        db.add(Section(user_id=user, song_id=song_id, key=key, name=key, start_s=start,
                       end_s=end, snapped="free", target_speed=100.0, **kw))
        db.commit()


_n = iter(range(10_000))


def add_rep(engine, user: str, song_id: str, section: str, speed: float, *, clean=1,
            retracts: str | None = None, rid: str | None = None, t: str | None = None):
    n = next(_n)
    with Session(engine) as db:
        db.add(Rep(id=rid or f"rep{n:04d}", user_id=user, song_id=song_id, section_key=section,
                   t=t or f"2026-02-01T10:{n % 60:02d}:00Z", speed=speed, semitones=0,
                   pass_=0 if retracts else 1, clean=clean, loop_s=5.0, source="ui",
                   retracted=1 if retracts else 0, retracts=retracts))
        db.commit()


def section_rows(engine, user: str, song_id: str) -> list[Section]:
    with Session(engine) as db:
        return list(db.exec(select(Section).where(Section.user_id == user,
                                                  Section.song_id == song_id)))


# list --------------------------------------------------------------------------------


def test_signed_out_is_401(client) -> None:
    assert client.get(API).status_code == 401


def test_list_is_mine_plus_readable_via_setlist_with_an_owned_flag(world) -> None:
    mine = add_song(world.engine, world.ada, title="Mine")
    theirs = add_song(world.engine, world.bo, title="Theirs", sha="cd" * 32)
    private = add_song(world.engine, world.bo, title="Private", sha="ef" * 32)
    gone = add_song(world.engine, world.ada, title="Gone", sha="01" * 32)
    add_setlist(world.engine, world.bo, theirs, members=[world.ada])
    with Session(world.engine) as db:
        db.get(Song, gone).deleted_at = T
        db.commit()
    res = world.client.get(API)
    assert res.status_code == 200
    rows = {r["id"]: r for r in res.json()["songs"]}
    assert set(rows) == {mine, theirs}
    assert rows[mine]["owned"] is True and rows[theirs]["owned"] is False
    assert private not in rows and gone not in rows
    assert rows[mine]["needs_audio"] is False and rows[mine]["duration_s"] == DURATION
    assert res.headers["cache-control"] == "no-store"


def test_list_flags_a_song_that_needs_audio(world) -> None:
    sid = add_song(world.engine, world.ada, sha=None)
    [row] = world.client.get(API).json()["songs"]
    assert row["id"] == sid and row["needs_audio"] is True and row["duration_s"] is None


# create (metadata only) ---------------------------------------------------------------


def test_metadata_only_create_makes_a_song_that_needs_audio(world) -> None:
    res = world.client.post(API, json={"title": " Riff ", "artist": "Band",
                                       "recording_tuning": "Eb standard"})
    assert res.status_code == 201
    body = res.json()
    assert body["needs_audio"] is True and body["title"] == "Riff"
    with Session(world.engine) as db:
        song = db.get(Song, body["id"])
        assert song.owner_id == world.ada and song.blob_sha256 is None
        assert song.recording_tuning == "Eb standard" and song.artist == "Band"


@pytest.mark.parametrize("body", [
    {}, {"title": "  "}, {"title": "x", "recording_tuning": "Banana"}, {"title": "x", "bpm": 1},
    {"title": 5},
])
def test_metadata_only_create_validates(world, body) -> None:
    res = world.client.post(API, json=body)
    assert res.status_code == 400 and "error" in res.json()


# get: the payload ----------------------------------------------------------------------


def test_payload_keys_are_a_superset_of_the_old_song(world) -> None:
    sid = add_song(world.engine, world.ada)
    res = world.client.get(f"{API}/{sid}")
    assert res.status_code == 200
    body = res.json()
    assert OLD_SONG_KEYS <= set(body)
    assert {"id", "owned", "needs_audio", "audio_url", "proxy_url", "peaks_url", "tempo_pct",
            "gain_db"} <= set(body)
    assert body["slug"] == sid == body["id"]
    assert body["shift"] == {"value": 0, "source": "derived"}
    assert body["setlist"] is None
    assert body["audio_url"] == f"/api/v1/songs/{sid}/audio?v={SHA[:8]}"
    assert body["proxy_url"] == f"/api/v1/songs/{sid}/proxy?v={SHA[:8]}"
    assert body["peaks_url"] == f"/api/v1/songs/{sid}/peaks?v={SHA[:8]}"
    [section] = body["sections"]
    assert OLD_SECTION_KEYS <= set(section)
    assert body["readiness"]["intervals"] is not None and body["readiness"]["ratio"] == 0.0
    assert res.headers["cache-control"] == "no-store"


def test_needs_audio_song_has_no_urls_and_no_full_song_section(world) -> None:
    sid = add_song(world.engine, world.ada, sha=None)
    body = world.client.get(f"{API}/{sid}").json()
    assert body["audio_url"] is None and body["proxy_url"] is None and body["peaks_url"] is None
    assert body["needs_audio"] is True and body["sections"] == []
    assert section_rows(world.engine, world.ada, sid) == []


def test_first_get_creates_my_full_song_section_once(world) -> None:
    sid = add_song(world.engine, world.ada)
    for _ in range(2):
        body = world.client.get(f"{API}/{sid}").json()
    [section] = body["sections"]
    assert section["full_song"] is True and section["start_s"] == 0.0
    assert section["end_s"] == DURATION and section["target_speed"] == 100.0
    [row] = section_rows(world.engine, world.ada, sid)
    assert row.full_song == 1 and row.key == section["id"]


def test_a_member_gets_a_full_song_section_of_their_own(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_section(world.engine, world.ada, sid, "solo", 10, 20)
    add_setlist(world.engine, world.ada, sid, members=[world.bo])
    world.as_("bo@example.com")
    body = world.client.get(f"{API}/{sid}").json()
    [section] = body["sections"]  # Ada's "solo" never shows
    assert section["full_song"] is True
    assert [r.full_song for r in section_rows(world.engine, world.bo, sid)] == [1]
    assert section_rows(world.engine, world.ada, sid)[0].key == "solo"
    assert len(section_rows(world.engine, world.ada, sid)) == 1  # the owner's rows untouched


def test_an_existing_section_suppresses_the_lazy_full_song(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_section(world.engine, world.ada, sid, "solo", 10, 20)
    body = world.client.get(f"{API}/{sid}").json()
    assert [s["id"] for s in body["sections"]] == ["solo"]


def test_sections_come_back_with_lanes_and_ancestors_in_span_order(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_section(world.engine, world.ada, sid, "part", 12, 18)
    add_section(world.engine, world.ada, sid, "solo", 10, 30)
    add_section(world.engine, world.ada, sid, "intro", 0, 8)
    body = world.client.get(f"{API}/{sid}").json()
    by = {s["id"]: s for s in body["sections"]}
    assert [s["id"] for s in body["sections"]] == ["intro", "solo", "part"]  # (start, -duration)
    assert by["solo"]["lane"] == 0 and by["part"]["lane"] == 1
    assert by["part"]["ancestors"] == ["solo"] and by["solo"]["ancestors"] == []


def test_a_stranger_gets_404(world) -> None:
    sid = add_song(world.engine, world.ada)
    world.as_("cy@example.com")
    res = world.client.get(f"{API}/{sid}")
    assert res.status_code == 404 and res.json() == {"error": "not_found"}
    assert world.client.get(f"{API}/nope").status_code == 404


def test_a_deleted_song_is_404_even_for_the_owner(world) -> None:
    sid = add_song(world.engine, world.ada)
    with Session(world.engine) as db:
        db.get(Song, sid).deleted_at = T
        db.commit()
    assert world.client.get(f"{API}/{sid}").status_code == 404


def test_loudness_gain_is_derived_at_serve_time(world) -> None:
    sid = add_song(world.engine, world.ada, loudness_lufs=-21.6, loudness_peak_dbfs=-6.0,
                   loudness_source="measured")
    body = world.client.get(f"{API}/{sid}").json()
    from woodshed import loudness
    assert body["loudness_gain_db"] == loudness.gain_db(-21.6, -6.0) != 0.0
    assert body["loudness"]["integrated_lufs"] == -21.6
    unmeasured = world.client.get(f"{API}/{add_song(world.engine, world.ada, sha='01' * 32)}")
    assert unmeasured.json()["loudness_gain_db"] == 0.0


# get: setlist, shift.source -------------------------------------------------------------


def test_shift_is_derived_from_the_setlist_tuning(world) -> None:
    sid = add_song(world.engine, world.ada, recording_tuning="E standard")
    slid, _ = add_setlist(world.engine, world.ada, sid, tuning="Eb standard")
    body = world.client.get(f"{API}/{sid}", params={"setlist": slid}).json()
    assert body["shift"] == {"value": -1, "source": "derived"}
    assert body["setlist"] == {"id": slid, "name": "Gig"}


def test_an_entry_default_beats_the_derived_shift(world) -> None:
    sid = add_song(world.engine, world.ada, recording_tuning="E standard")
    slid, _ = add_setlist(world.engine, world.ada, sid, tuning="Eb standard", default_shift=2)
    body = world.client.get(f"{API}/{sid}", params={"setlist": slid}).json()
    assert body["shift"] == {"value": 2, "source": "entry"}


def test_my_override_beats_the_entry_and_an_explicit_zero_counts(world) -> None:
    sid = add_song(world.engine, world.ada, recording_tuning="E standard")
    slid, _ = add_setlist(world.engine, world.ada, sid, tuning="Eb standard", default_shift=2,
                          members=[world.bo])
    with Session(world.engine) as db:
        db.add(UserEntryOverride(user_id=world.bo, setlist_id=slid, song_id=sid, shift=0,
                                 tempo_pct=80.0, gain_db=-3.0))
        db.commit()
    world.as_("bo@example.com")
    body = world.client.get(f"{API}/{sid}", params={"setlist": slid}).json()
    assert body["shift"] == {"value": 0, "source": "override"}
    assert body["tempo_pct"] == 80.0 and body["gain_db"] == -3.0
    world.as_("ada@example.com")  # Ada has no override: she sees the entry default
    assert world.client.get(f"{API}/{sid}", params={"setlist": slid}).json()["shift"] == {
        "value": 2, "source": "entry"}


def test_a_missing_tuning_derives_zero(world) -> None:
    sid = add_song(world.engine, world.ada, recording_tuning=None)
    slid, _ = add_setlist(world.engine, world.ada, sid, tuning="Eb standard")
    assert world.client.get(f"{API}/{sid}", params={"setlist": slid}).json()["shift"] == {
        "value": 0, "source": "derived"}


def test_a_stale_or_foreign_setlist_param_degrades_to_no_setlist(world) -> None:
    sid = add_song(world.engine, world.ada, recording_tuning="E standard")
    foreign, _ = add_setlist(world.engine, world.bo, None, tuning="Eb standard")
    other_song = add_song(world.engine, world.ada, sha="01" * 32)
    not_in, _ = add_setlist(world.engine, world.ada, other_song, tuning="Eb standard")
    for param in ("nope", foreign, not_in):
        res = world.client.get(f"{API}/{sid}", params={"setlist": param})
        assert res.status_code == 200, param
        assert res.json()["shift"] == {"value": 0, "source": "derived"}
        assert res.json()["setlist"] is None


def test_a_removed_entry_gives_no_setlist(world) -> None:
    sid = add_song(world.engine, world.ada, recording_tuning="E standard")
    slid, eid = add_setlist(world.engine, world.ada, sid, tuning="Eb standard")
    with Session(world.engine) as db:
        db.get(SetlistEntry, eid).removed_at = T
        db.commit()
    assert world.client.get(f"{API}/{sid}", params={"setlist": slid}).json()["setlist"] is None


# get: ledger-derived numbers -------------------------------------------------------------


def _domain_view(engine, user: str, sid: str):
    with Session(engine) as db:
        song = db.get(Song, sid)
        rows = list(db.exec(select(Section).where(Section.user_id == user,
                                                  Section.song_id == sid)))
        reps = [domain.rep_from_row(r) for r in db.exec(
            select(Rep).where(Rep.user_id == user, Rep.song_id == sid))]
        return domain.song_from_rows(song, sections=rows, blob=db.get(AudioBlob, SHA)), reps


def test_starting_speed_and_clean_at_speed_match_the_old_handler(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_section(world.engine, world.ada, sid, "solo", 10, 30, start_speed=50.0)
    add_section(world.engine, world.ada, sid, "full", 0, DURATION, full_song=1)
    for speed in (50, 50, 50, 55, 55):  # 3 clean at 50 earns 55; 2 banked at 55
        add_rep(world.engine, world.ada, sid, "solo", speed)
    add_rep(world.engine, world.ada, sid, "full", 80, clean=0, t="2026-03-01T10:00:00Z")
    body = world.client.get(f"{API}/{sid}").json()
    song, reps = _domain_view(world.engine, world.ada, sid)
    by = {s["id"]: s for s in body["sections"]}
    for section in song.sections:
        assert by[section.id]["starting_speed_pct"] == WoodshedHandler._section_starting_speed(
            reps, song, section)
        assert by[section.id]["clean_at_speed"] == WoodshedHandler._section_clean_at_speed(
            reps, song, section)
    assert by["solo"]["starting_speed_pct"] == 55.0 and by["solo"]["clean_at_speed"] == 2
    assert by["full"]["starting_speed_pct"] == 80.0 and by["full"]["clean_at_speed"] == 0


def test_readiness_equals_practice_song_readiness_and_honours_retractions(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_section(world.engine, world.ada, sid, "solo", 10, 30)
    for _ in range(3):
        add_rep(world.engine, world.ada, sid, "solo", 100)
    add_rep(world.engine, world.ada, sid, "solo", 100, rid="mistake")
    body = world.client.get(f"{API}/{sid}").json()
    song, reps = _domain_view(world.engine, world.ada, sid)
    expected = practice.song_readiness(song, reps, song.practice)
    assert body["readiness"]["ratio"] == expected.ratio > 0
    assert [i["span_id"] for i in body["readiness"]["intervals"]] == [
        i.span_id for i in expected.intervals]
    # A retraction is an appended row and the readiness drops with it.
    for r in ledger.resolve(reps)[:3]:
        add_rep(world.engine, world.ada, sid, "solo", 100, retracts=r.id)
    after = world.client.get(f"{API}/{sid}").json()
    assert after["readiness"]["ratio"] == 0.0
    # Back to the floor: nobody set this section's Start, so the section default (60).
    assert [s for s in after["sections"] if s["id"] == "solo"][0]["starting_speed_pct"] == 60.0


def test_other_users_reps_never_count(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_setlist(world.engine, world.ada, sid, members=[world.bo])
    add_section(world.engine, world.ada, sid, "solo", 10, 30)
    add_section(world.engine, world.bo, sid, "solo", 10, 30)
    for _ in range(3):
        add_rep(world.engine, world.ada, sid, "solo", 50)
    world.as_("bo@example.com")
    [s] = world.client.get(f"{API}/{sid}").json()["sections"]
    assert s["starting_speed_pct"] == 60.0 and s["clean_at_speed"] == 0


def test_an_unset_start_is_the_default_100_whole_song_60_section_and_never_stored(world) -> None:
    """Paolo, 2026-12-22: the whole song starts at 100% (85% until later that day) and any
    other section at 60% unless the person practising has set a Start. The song-level
    `practice.start_speed` that migrate-local copied in (50 on every imported song, a tool
    default nobody chose) no longer outranks it."""
    sid = add_song(world.engine, world.ada)
    with Session(world.engine) as db:
        db.add(models.UserSongSettings(user_id=world.ada, song_id=sid,
                                       practice_json='{"start_speed": 50}'))
        db.commit()
    add_section(world.engine, world.ada, sid, "full", 0, DURATION, full_song=1)
    add_section(world.engine, world.ada, sid, "riff", 10, 20)
    add_section(world.engine, world.ada, sid, "lick", 12, 14, start_speed=75.0)
    by = {s["id"]: s for s in world.client.get(f"{API}/{sid}").json()["sections"]}
    assert by["full"]["starting_speed_pct"] == 100.0 and by["full"]["start_speed"] is None
    assert by["riff"]["starting_speed_pct"] == 60.0 and by["riff"]["start_speed"] is None
    assert by["lick"]["starting_speed_pct"] == 75.0, "a Start someone set wins"
    # The forms show the default for an unset Start, from the server, not a number of their own.
    assert (by["full"]["default_start_speed"], by["riff"]["default_start_speed"]) == (100.0, 60.0)
    put = world.client.put(f"{API}/{sid}/sections/riff", json={
        "name": "Riff", "start_s": 10, "end_s": 20, "target_speed": 100})
    assert put.status_code == 200
    [riff] = [s for s in put.json()["sections"] if s["id"] == "riff"]
    assert riff["start_speed"] is None and riff["default_start_speed"] == 60.0


def test_each_section_carries_its_own_progress_derived_from_my_ledger(world) -> None:
    """2026-12-22: the song screen's list shows each section's progress the way the song list
    shows each song's -- `practice.reached` (best sustained speed over target), when it was last
    played, and whether it is getting rusty. Derived per request, never stored."""
    sid = add_song(world.engine, world.ada)
    add_setlist(world.engine, world.ada, sid, members=[world.bo])
    add_section(world.engine, world.ada, sid, "solo", 10, 30, start_speed=50.0)
    add_section(world.engine, world.ada, sid, "riff", 30, 40)
    for _ in range(3):
        add_rep(world.engine, world.ada, sid, "solo", 80, t="2026-12-01T10:00:00Z")
    by = {s["id"]: s for s in world.client.get(f"{API}/{sid}").json()["sections"]}
    assert by["solo"]["reached"] == 0.8
    assert by["solo"]["last_practised"].startswith("2026-12-01T10:00:00")
    assert by["solo"]["is_cold"] is False, "0.8 is not above the 0.8 rusty threshold"
    assert by["riff"]["reached"] == 0.0 and by["riff"]["last_practised"] is None
    assert by["riff"]["is_cold"] is False
    # Bo's sections, Bo's ledger: none of Ada's reps show up for him.
    add_section(world.engine, world.bo, sid, "solo", 10, 30)
    world.as_("bo@example.com")
    [his] = world.client.get(f"{API}/{sid}").json()["sections"]
    assert his["reached"] == 0.0 and his["last_practised"] is None


def test_ladder_settings_are_each_persons_own(world) -> None:
    """Marzio's Start and Reps are his: the same song in a shared setlist, each with their own."""
    sid = add_song(world.engine, world.ada)
    add_setlist(world.engine, world.ada, sid, members=[world.bo])
    add_section(world.engine, world.ada, sid, "solo", 10, 30, start_speed=50.0, reps_to_advance=3)
    add_section(world.engine, world.bo, sid, "solo", 10, 30, start_speed=80.0, reps_to_advance=1)
    [mine] = world.client.get(f"{API}/{sid}").json()["sections"]
    world.as_("bo@example.com")
    [his] = world.client.get(f"{API}/{sid}").json()["sections"]
    assert (mine["starting_speed_pct"], mine["reps_to_advance"]) == (50.0, 3)
    assert (his["starting_speed_pct"], his["reps_to_advance"]) == (80.0, 1)


def test_my_tempo_override_and_cues_shape_the_payload(world) -> None:
    sid = add_song(world.engine, world.ada, tempo_bpm=100.0)
    add_setlist(world.engine, world.ada, sid, members=[world.bo])
    with Session(world.engine) as db:
        db.add(models.UserSongSettings(user_id=world.bo, song_id=sid,
                                       practice_json='{"start_speed": 70}',
                                       tempo_override_json='{"bpm": 120.0}'))
        db.add(models.Cue(user_id=world.bo, song_id=sid, at_s=5.0, driver="gx100",
                          payload_json='{"patch": "A1"}'))
        db.commit()
    world.as_("bo@example.com")
    body = world.client.get(f"{API}/{sid}").json()
    assert body["tempo"]["bpm"] == 120.0 and body["practice"]["start_speed"] == 70
    assert body["patch_changes"] == [{"at_s": 5.0, "patch": "A1"}]
    world.as_("ada@example.com")
    assert world.client.get(f"{API}/{sid}").json()["tempo"]["bpm"] == 100.0


# patch ---------------------------------------------------------------------------------


def test_owner_patches_declarations(world) -> None:
    sid = add_song(world.engine, world.ada)
    res = world.client.patch(f"{API}/{sid}", json={
        "title": "New", "artist": "Z", "album": "LP", "recording_tuning": "Eb standard",
        "tempo": {"bpm": 116.5, "grid_offset_s": 0.25, "time_signature": "3/4"},
        "loudness": {"integrated_lufs": -14.0, "peak_dbfs": -1.0}})
    assert res.status_code == 200
    body = res.json()
    assert (body["title"], body["artist"], body["album"]) == ("New", "Z", "LP")
    assert body["recording"]["tuning"] == "Eb standard"
    assert body["tempo"]["bpm"] == 116.5 and body["tempo"]["source"] == "manual"
    assert body["tempo"]["time_signature"] == "3/4"
    assert body["loudness"]["integrated_lufs"] == -14.0 and body["loudness"]["source"] == "manual"
    assert body["loudness_gain_db"] != 0.0
    with Session(world.engine) as db:
        s = db.get(Song, sid)
        assert s.tempo_bpm == 116.5 and s.grid_offset_s == 0.25 and s.updated_at != T


def test_patch_is_partial_and_null_clears_optional_fields(world) -> None:
    sid = add_song(world.engine, world.ada, artist="Keep", recording_tuning="Eb standard")
    res = world.client.patch(f"{API}/{sid}", json={"recording_tuning": None})
    assert res.status_code == 200
    with Session(world.engine) as db:
        s = db.get(Song, sid)
        assert s.recording_tuning is None and s.artist == "Keep" and s.title == "Can't Stop"


@pytest.mark.parametrize("body", [
    {"title": ""}, {"title": None}, {"recording_tuning": "Banana"}, {"bogus": 1},
    {"tempo": {"bpm": -1}}, {"loudness": {"integrated_lufs": 3}}, {"tempo": {"nope": 1}},
])
def test_patch_validates(world, body) -> None:
    sid = add_song(world.engine, world.ada)
    res = world.client.patch(f"{API}/{sid}", json=body)
    assert res.status_code == 400 and "error" in res.json()


def test_patch_by_a_member_or_stranger_is_404_and_changes_nothing(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_setlist(world.engine, world.ada, sid, members=[world.bo])
    for who in ("bo@example.com", "cy@example.com"):
        world.as_(who)
        assert world.client.patch(f"{API}/{sid}", json={"title": "Hacked"}).status_code == 404
    with Session(world.engine) as db:
        assert db.get(Song, sid).title == "Can't Stop"


# delete --------------------------------------------------------------------------------


def test_owner_soft_deletes_and_reps_survive(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_section(world.engine, world.ada, sid, "solo", 10, 30)
    add_rep(world.engine, world.ada, sid, "solo", 50)
    res = world.client.delete(f"{API}/{sid}")
    assert res.status_code == 204
    assert world.client.get(f"{API}/{sid}").status_code == 404
    assert world.client.get(API).json()["songs"] == []
    with Session(world.engine) as db:
        assert db.get(Song, sid).deleted_at is not None
        assert len(db.exec(select(Rep)).all()) == 1
    assert world.client.delete(f"{API}/{sid}").status_code == 404  # already gone


def test_delete_by_member_or_stranger_is_404(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_setlist(world.engine, world.ada, sid, members=[world.bo])
    for who in ("bo@example.com", "cy@example.com"):
        world.as_(who)
        assert world.client.delete(f"{API}/{sid}").status_code == 404
    with Session(world.engine) as db:
        assert db.get(Song, sid).deleted_at is None


def test_delete_needs_a_confirm_while_the_song_is_in_a_shared_setlist(world) -> None:
    sid = add_song(world.engine, world.ada)
    slid, _ = add_setlist(world.engine, world.ada, sid, members=[world.bo])
    res = world.client.delete(f"{API}/{sid}")
    assert res.status_code == 409
    assert res.json()["error"] == "confirm" and res.json()["affected"] == 1  # was in_shared_setlist
    with Session(world.engine) as db:
        assert db.get(Song, sid).deleted_at is None
    # Once the entry is removed (or the setlist deleted), the song can go.
    with Session(world.engine) as db:
        db.exec(select(SetlistEntry)).first().removed_at = T
        db.commit()
    assert world.client.delete(f"{API}/{sid}").status_code == 204


def test_delete_ignores_unshared_and_deleted_setlists(world) -> None:
    sid = add_song(world.engine, world.ada)
    add_setlist(world.engine, world.ada, sid)  # only the owner is in it: not shared
    shared, _ = add_setlist(world.engine, world.ada, sid, members=[world.bo], name="old")
    with Session(world.engine) as db:
        db.get(Setlist, shared).deleted_at = T
        db.commit()
    assert world.client.delete(f"{API}/{sid}").status_code == 204


def test_manual_speed_up_resumes_where_i_last_played_not_one_rung_higher(world) -> None:
    """Auto speed-up off (2026-12-22): three clean reps at 60% earn 60%, but nothing moves me
    to 65% -- not during the session and not on the next visit. I resume at the speed I last
    played, with its clean reps shown as banked (up to the count that makes it "ready")."""
    sid = add_song(world.engine, world.ada)
    add_section(world.engine, world.ada, sid, "riff", 10, 20)
    for _ in range(3):
        add_rep(world.engine, world.ada, sid, "riff", 60.0)
    riff = lambda: next(s for s in world.client.get(f"{API}/{sid}").json()["sections"]  # noqa: E731
                        if s["id"] == "riff")
    body = world.client.get(f"{API}/{sid}").json()
    assert body["auto_advance"] is True
    assert riff()["starting_speed_pct"] == 65.0, "auto: the rung above the one earned"
    defaults = world.client.get("/api/v1/me/settings").json()["defaults"]
    world.client.put("/api/v1/me/settings", json={"defaults": {**defaults, "auto_advance": False}})
    assert world.client.get(f"{API}/{sid}").json()["auto_advance"] is False
    assert (riff()["starting_speed_pct"], riff()["clean_at_speed"]) == (60.0, 3)
    add_rep(world.engine, world.ada, sid, "riff", 70.0, clean=0)  # I sped up by hand, one pass
    assert (riff()["starting_speed_pct"], riff()["clean_at_speed"]) == (70.0, 0)
    # never practised: the Start, as with auto
    add_section(world.engine, world.ada, sid, "lick", 12, 14)
    lick = next(s for s in world.client.get(f"{API}/{sid}").json()["sections"] if s["id"] == "lick")
    assert lick["starting_speed_pct"] == 60.0
