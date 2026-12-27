"""`POST /songs/{id}/audio`: a recording for a song that was created without one."""

from __future__ import annotations

import hashlib

import pytest
from sqlmodel import Session, select
from test_blobs import fake_probe, rows, tmp_is_empty, wav_bytes
from test_songs_api import add_section, add_setlist, add_song
from test_upload_analysis import Recorder

from woodshed.hosted.db.models import AudioBlob, Rep, Section, Song, User
from woodshed.hosted.jobs import WAITING

DATA = wav_bytes()  # fake_probe calls every file 0.5 s long
SHA = hashlib.sha256(DATA).hexdigest()


@pytest.fixture
def client(make_client):
    client = make_client(probe=fake_probe)
    client.app.state.analysis_queue = Recorder()
    return client


@pytest.fixture
def ada(client, login) -> str:
    return login(client, "ada@example.com")[0]


def attach(client, song_id: str, data: bytes = DATA, **kw):
    return client.post(f"/api/v1/songs/{song_id}/audio",
                       files={"file": ("x.wav", data, "audio/wav")}, **kw)


def ends(engine, song_id: str) -> dict[str, float]:
    with Session(engine) as db:
        return {s.key: s.end_s for s in db.exec(select(Section).where(Section.song_id == song_id))}


def test_the_owner_attaches_and_the_song_becomes_playable(client, engine, ada, tmp_path) -> None:
    sid = add_song(engine, ada, title="Mine", sha=None, recording_tuning="Eb standard")
    res = attach(client, sid)
    assert res.status_code == 200, res.text
    body = res.json()
    assert (body["id"], body["needs_audio"], body["blob_sha8"]) == (sid, False, SHA[:8])
    assert (body["title"], body["recording_tuning"]) == ("Mine", "Eb standard")  # untouched
    assert (tmp_path / "blobs" / SHA[:2] / SHA).read_bytes() == DATA
    assert tmp_is_empty(tmp_path)
    assert len(rows(engine, Song)) == 1, "the same song, not a second one"

    song = client.get(f"/api/v1/songs/{sid}").json()
    assert song["needs_audio"] is False and song["audio_url"]
    assert [s["full_song"] for s in song["sections"]] == [True]
    assert client.get(song["audio_url"]).content == DATA
    calls = client.app.state.analysis_queue.calls
    assert [(k, kw.get("priority")) for k, _, kw in calls] == [(f"analysis:{SHA}", WAITING)]


def test_a_member_and_a_stranger_get_404_and_nothing_is_stored(
    client, engine, login, ada, tmp_path
) -> None:
    bo, _ = login(client, "bo@example.com")
    sid = add_song(engine, ada, sha=None)
    add_setlist(engine, ada, sid, members=[bo])
    assert client.get(f"/api/v1/songs/{sid}").status_code == 200, "Bo reads it"
    assert attach(client, sid).status_code == 404
    login(client, "cy@example.com")
    assert attach(client, sid).status_code == 404
    login(client, "ada@example.com")
    assert attach(client, "nope").status_code == 404
    assert rows(engine, AudioBlob) == [] and not (tmp_path / "blobs").exists()


def test_signed_out_is_401_and_a_foreign_origin_403(client, engine, ada) -> None:
    sid = add_song(engine, ada, sha=None)
    assert attach(client, sid, headers={"Origin": "https://evil.example"}).status_code == 403
    client.cookies.clear()
    assert attach(client, sid).status_code == 401


def test_a_song_that_has_a_recording_keeps_it(client, engine, ada) -> None:
    sid = add_song(engine, ada, sha=None)
    assert attach(client, sid).status_code == 200
    res = attach(client, sid, wav_bytes(660))
    assert res.status_code == 409 and res.json()["error"] == "has_audio"
    assert [s.blob_sha256 for s in rows(engine, Song)] == [SHA]


def test_losing_a_race_to_another_upload_is_409(make_client, login, engine) -> None:
    """The first check passes, then another tab binds a recording while this one streams."""
    sid = ""

    def racing_probe(path):
        with Session(engine) as db:
            other = "b" * 64
            db.add(AudioBlob(sha256=other, bytes=1, ext="wav", duration_s=1.0,
                             analysis_state="done"))
            db.flush()
            song = db.get(Song, sid)
            song.blob_sha256 = other
            db.add(song)
            db.commit()
        return fake_probe(path)

    client = make_client(probe=racing_probe)
    uid, _ = login(client)
    sid = add_song(engine, uid, sha=None)
    res = attach(client, sid)
    assert res.status_code == 409 and res.json()["error"] == "has_audio"
    assert [s.blob_sha256 for s in rows(engine, Song)] == ["b" * 64]


def test_the_upload_limits_apply(client, engine, ada, tmp_path) -> None:
    sid = add_song(engine, ada, sha=None)
    assert attach(client, sid, b"NOTAUDIO" * 10).json()["error"] == "not_audio"
    res = client.post(f"/api/v1/songs/{sid}/audio", files={"other": ("x", b"y")})
    assert (res.status_code, res.json()["error"]) == (400, "file_required")
    res = client.post(f"/api/v1/songs/{sid}/audio", json={})
    assert (res.status_code, res.json()["error"]) == (415, "unsupported_media_type")
    with Session(engine) as db:
        db.get(User, ada).upload_quota_bytes = len(DATA) - 1
        db.commit()
    res = attach(client, sid)
    assert (res.status_code, res.json()["error"]) == (413, "quota")
    assert rows(engine, AudioBlob) == [] and rows(engine, Song)[0].blob_sha256 is None
    assert tmp_is_empty(tmp_path)


def test_bytes_the_server_already_has_are_shared_not_probed_again(client, engine, ada) -> None:
    first, second = (add_song(engine, ada, sha=None) for _ in range(2))
    assert attach(client, first).status_code == attach(client, second).status_code == 200
    assert len(rows(engine, AudioBlob)) == 1


def test_sections_a_hair_past_the_end_are_trimmed_for_everyone(
    client, engine, login, ada
) -> None:
    """Another encoding of the same record can be a little shorter. Left alone, a section past
    the end would make `sections.validate` refuse EVERY later edit of the song's sections."""
    bo, _ = login(client, "bo@example.com")
    login(client, "ada@example.com")
    sid = add_song(engine, ada, sha=None)
    add_section(engine, ada, sid, "whole", 0.0, 0.7)
    add_section(engine, ada, sid, "riff", 0.1, 0.3)
    add_section(engine, bo, sid, "bos", 0.2, 0.6)
    assert attach(client, sid).status_code == 200
    assert ends(engine, sid) == {"whole": 0.5, "riff": 0.3, "bos": 0.5}


@pytest.mark.parametrize("spans", [
    [(0.0, 3.0)],  # far past the end: a different recording
    [(0.6, 0.9)],  # nothing of it is left
    [(0.0, 0.7), (0.0, 0.8)],  # trimming would make two identical sections
], ids=["far", "gone", "duplicate"])
def test_a_recording_too_short_for_the_sections_is_refused(client, engine, ada, spans) -> None:
    sid = add_song(engine, ada, sha=None)
    for i, (start, end) in enumerate(spans):
        add_section(engine, ada, sid, f"s{i}", start, end)
    res = attach(client, sid)
    assert res.status_code == 409 and res.json()["error"] == "too_short"
    assert res.json()["duration_s"] == 0.5
    assert ends(engine, sid) == {f"s{i}": e for i, (_, e) in enumerate(spans)}
    assert rows(engine, Song)[0].blob_sha256 is None
    assert rows(engine, Rep) == []
