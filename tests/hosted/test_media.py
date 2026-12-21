"""docs/09 task 2.7: audio / proxy / peaks / beats. Range behaves like `test_server.py`'s
range tests; the cache header is `immutable` exactly when `?v=` names the blob."""

from __future__ import annotations

import json

import numpy as np
import pytest
from sqlmodel import Session, select

from woodshed import beats as beats_module
from woodshed.hosted import media
from woodshed.hosted.db.models import (
    AudioBlob,
    CacheEntry,
    Section,
    Setlist,
    SetlistEntry,
    SetlistMember,
    Song,
)
from woodshed.hosted.storage.blobs import blob_path
from woodshed.server import parse_byte_range as old_parse_byte_range

API = "/api/v1/songs"
AUDIO = bytes(range(12))  # 12 bytes, like test_server.py's fixture, so range maths is checkable
SHA = "ab" * 32
V = SHA[:8]
IMMUTABLE = "private, max-age=31536000, immutable"


# parse_byte_range: lifted from server.py, same 14 cases as tests/test_server.py ---------


@pytest.mark.parametrize(
    "header,expected",
    [
        ("bytes=0-9", (0, 10)),
        ("bytes=4-7", (4, 8)),
        ("bytes=6-", (6, 12)),
        ("bytes=-3", (9, 12)),
        ("bytes=-99", (0, 12)),
        ("bytes=11-99", (11, 12)),
        ("bytes=12-", ()),
        ("bytes=5-2", None),
        ("bytes=x-y", None),
        ("bytes=", None),
        ("bytes=0-4,8-9", None),
        ("items=0-1", None),
        ("bananas", None),
        ("", None),
    ],
)
def test_the_range_parser_only_answers_what_a_player_asks(header, expected) -> None:
    assert media.parse_byte_range(header, 12) == expected
    assert old_parse_byte_range(header, 12) == expected  # the two copies never drift


def test_cache_control_is_immutable_only_for_a_matching_v() -> None:
    assert media.cache_control(V, SHA) == IMMUTABLE
    for v in (None, "", "deadbeef", SHA, V.upper()):
        assert media.cache_control(v, SHA) == "no-store"


# fixtures ----------------------------------------------------------------------------------


@pytest.fixture
def world(client, engine, login, tmp_path):
    class World:
        pass

    w = World()
    w.client, w.engine, w.data = client, engine, tmp_path
    w.ada, _ = login(client, "ada@example.com")
    w.bo, _ = login(client, "bo@example.com")
    w.cy, _ = login(client, "cy@example.com")
    w.as_ = lambda email: login(client, email)
    w.as_("ada@example.com")
    return w


def add_song(w, owner: str, *, sha: str | None = SHA, data: bytes = AUDIO, duration=100.0) -> str:
    with Session(w.engine) as db:
        if sha:
            if db.get(AudioBlob, sha) is None:
                db.add(AudioBlob(sha256=sha, bytes=len(data), ext="wav", duration_s=duration,
                                 analysis_state="done"))
            path = blob_path(w.data, sha)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            db.flush()
        song = Song(owner_id=owner, title="S", blob_sha256=sha, tempo_bpm=120.0)
        db.add(song)
        db.commit()
        return song.id


def share(w, owner: str, song_id: str, member: str) -> None:
    with Session(w.engine) as db:
        sl = Setlist(owner_id=owner, name="Gig")
        db.add(sl)
        db.flush()
        db.add(SetlistMember(setlist_id=sl.id, user_id=owner, role="owner"))
        db.add(SetlistMember(setlist_id=sl.id, user_id=member, role="member"))
        db.add(SetlistEntry(setlist_id=sl.id, song_id=song_id, position=0, added_by=owner))
        db.commit()


# audio ---------------------------------------------------------------------------------------


def test_audio_is_served_whole_with_ranges_advertised(world) -> None:
    sid = add_song(world, world.ada)
    res = world.client.get(f"{API}/{sid}/audio", params={"v": V})
    assert res.status_code == 200 and res.content == AUDIO
    assert res.headers["accept-ranges"] == "bytes"
    assert res.headers["content-length"] == "12"
    assert res.headers["content-type"].startswith("audio/")


def test_audio_honours_a_byte_range(world) -> None:
    sid = add_song(world, world.ada)
    res = world.client.get(f"{API}/{sid}/audio", params={"v": V}, headers={"Range": "bytes=4-7"})
    assert res.status_code == 206 and res.content == AUDIO[4:8]
    assert res.headers["content-range"] == "bytes 4-7/12"
    assert res.headers["content-length"] == "4"
    assert res.headers["cache-control"] == IMMUTABLE


def test_audio_open_ended_and_suffix_ranges(world) -> None:
    sid = add_song(world, world.ada)
    tail = world.client.get(f"{API}/{sid}/audio", headers={"Range": "bytes=-3"})
    assert tail.status_code == 206 and tail.content == AUDIO[9:]
    rest = world.client.get(f"{API}/{sid}/audio", headers={"Range": "bytes=6-"})
    assert rest.status_code == 206 and rest.headers["content-range"] == "bytes 6-11/12"


def test_audio_unsatisfiable_range_is_416(world) -> None:
    sid = add_song(world, world.ada)
    res = world.client.get(f"{API}/{sid}/audio", headers={"Range": "bytes=12-"})
    assert res.status_code == 416 and res.headers["content-range"] == "bytes */12"
    assert res.content == b""


def test_audio_garbage_range_is_the_whole_file(world) -> None:
    sid = add_song(world, world.ada)
    res = world.client.get(f"{API}/{sid}/audio", headers={"Range": "bytes=0-4,8-9"})
    assert res.status_code == 200 and res.content == AUDIO


def test_audio_streams_files_bigger_than_one_chunk(world) -> None:
    data = (bytes(range(256)) * 20_000)[: 3 * 1024 * 1024 + 17]
    sid = add_song(world, world.ada, sha="cd" * 32, data=data)
    res = world.client.get(f"{API}/{sid}/audio")
    assert res.content == data
    lo, hi = 1024 * 1024 - 5, 2 * 1024 * 1024 + 5
    part = world.client.get(f"{API}/{sid}/audio", headers={"Range": f"bytes={lo}-{hi}"})
    assert part.content == data[lo : hi + 1]


def test_cache_header_is_immutable_exactly_when_v_matches(world) -> None:
    sid = add_song(world, world.ada)
    url = f"{API}/{sid}/audio"
    assert world.client.get(url, params={"v": V}).headers["cache-control"] == IMMUTABLE
    for params in ({}, {"v": "deadbeef"}, {"v": V[:4]}):
        assert world.client.get(url, params=params).headers["cache-control"] == "no-store"


def test_a_member_can_read_through_a_shared_setlist(world) -> None:
    sid = add_song(world, world.ada)
    share(world, world.ada, sid, world.bo)
    world.as_("bo@example.com")
    assert world.client.get(f"{API}/{sid}/audio").content == AUDIO


@pytest.mark.parametrize("route", ["audio", "proxy", "peaks", "sections/k/beats"])
def test_a_stranger_gets_404_everywhere(world, route) -> None:
    sid = add_song(world, world.ada)
    with Session(world.engine) as db:
        db.add(Section(user_id=world.cy, song_id=sid, key="k", name="k", start_s=0, end_s=5))
        db.commit()
    world.as_("cy@example.com")
    res = world.client.get(f"{API}/{sid}/{route}", params={"v": V})
    assert res.status_code == 404 and res.json() == {"error": "not_found"}


@pytest.mark.parametrize("route", ["audio", "proxy", "peaks"])
def test_signed_out_is_401_and_unknown_or_needs_audio_is_404(world, route) -> None:
    needs = add_song(world, world.ada, sha=None)
    assert world.client.get(f"{API}/{needs}/{route}").status_code == 404
    assert world.client.get(f"{API}/missing/{route}").status_code == 404
    world.client.cookies.clear()
    assert world.client.get(f"{API}/{needs}/{route}").status_code == 401


def test_a_deleted_song_and_a_missing_file_are_404(world) -> None:
    sid = add_song(world, world.ada)
    blob_path(world.data, SHA).unlink()
    assert world.client.get(f"{API}/{sid}/audio").status_code == 404
    other = add_song(world, world.ada, sha="cd" * 32)
    with Session(world.engine) as db:
        db.get(Song, other).deleted_at = "2026-01-01T00:00:00Z"
        db.commit()
    assert world.client.get(f"{API}/{other}/audio").status_code == 404


# proxy ---------------------------------------------------------------------------------------


def test_proxy_is_built_once_cached_and_range_served(world, monkeypatch) -> None:
    built = []

    def fake_encode(src, dest):
        built.append(src)
        dest.write_bytes(b"OggS" + bytes(range(60)))

    monkeypatch.setattr(media, "encode_proxy", fake_encode)
    sid = add_song(world, world.ada)
    url = f"{API}/{sid}/proxy"
    res = world.client.get(url, params={"v": V})
    assert res.status_code == 200 and res.content.startswith(b"OggS")
    assert res.headers["content-type"] == "audio/ogg" and res.headers["cache-control"] == IMMUTABLE
    part = world.client.get(url, params={"v": V}, headers={"Range": "bytes=0-3"})
    assert part.status_code == 206 and part.content == b"OggS"
    assert len(built) == 1  # the second request read the cache
    assert (world.data / "cache" / "proxy" / f"{SHA}.opus").is_file()
    with Session(world.engine) as db:
        [row] = db.exec(select(CacheEntry).where(CacheEntry.kind == "proxy")).all()
        assert row.blob_sha256 == SHA and row.rel_path == f"cache/proxy/{SHA}.opus"
        assert row.bytes == 64


def test_proxy_failure_is_503_and_leaves_no_partial_file(world, monkeypatch) -> None:
    from woodshed.errors import WoodshedError

    def boom(src, dest):
        dest.write_bytes(b"half")
        raise WoodshedError("no ffmpeg")

    monkeypatch.setattr(media, "encode_proxy", boom)
    sid = add_song(world, world.ada)
    res = world.client.get(f"{API}/{sid}/proxy")
    assert res.status_code == 503 and res.json()["error"] == "unavailable"
    assert not list((world.data / "cache" / "proxy").glob("*"))


# peaks ---------------------------------------------------------------------------------------


def test_peaks_are_computed_cached_and_leveled(world, monkeypatch) -> None:
    calls = []

    def fake_decode(path, sample_rate, **kw):
        calls.append((path, sample_rate, kw))
        return np.sin(np.linspace(0, 200, 44_100, dtype=np.float32)), sample_rate

    monkeypatch.setattr(media, "decode_mono", fake_decode)
    sid = add_song(world, world.ada)
    res = world.client.get(f"{API}/{sid}/peaks", params={"v": V})
    assert res.status_code == 200
    body = res.json()
    assert body["level"] == 1024 and len(body["peaks"]) == 1024
    assert all(lo <= hi for lo, hi in body["peaks"])
    assert res.headers["cache-control"] == IMMUTABLE
    deep = world.client.get(f"{API}/{sid}/peaks", params={"v": V, "level": 4096}).json()
    assert deep["level"] == 4096 and len(deep["peaks"]) == 4096
    assert len(calls) == 1  # one decode, all three levels cached together
    assert json.loads((world.data / "cache" / "peaks" / f"{SHA}.json").read_text())
    assert world.client.get(f"{API}/{sid}/peaks", params={"level": 7}).status_code == 404
    assert world.client.get(f"{API}/{sid}/peaks", params={"level": "x"}).status_code == 400
    assert world.client.get(f"{API}/{sid}/peaks").headers["cache-control"] == "no-store"


# beats ---------------------------------------------------------------------------------------


def _section(w, user: str, sid: str, key="solo", start=10.0, end=20.0) -> None:
    with Session(w.engine) as db:
        db.add(Section(user_id=user, song_id=sid, key=key, name=key, start_s=start, end_s=end))
        db.commit()


def test_beats_fit_the_users_section_in_source_seconds_and_cache(world, monkeypatch) -> None:
    seen = {}

    def fake_decode(path, sample_rate, start_s=None, duration_s=None):
        seen.update(start_s=start_s, duration_s=duration_s)
        return np.zeros(int(sample_rate * (duration_s or 1)), dtype=np.float32), sample_rate

    def fake_fit(samples, sample_rate, *, start_s, bpm_prior, section_id=None, duration_s=None):
        seen["fit"] = (start_s, bpm_prior, section_id)
        return {"version": 1, "section_id": section_id, "beats": [start_s + 0.5], "bpm": 120.0}

    monkeypatch.setattr(media, "decode_mono", fake_decode)
    monkeypatch.setattr(beats_module, "fit_span", fake_fit)
    sid = add_song(world, world.ada)
    _section(world, world.ada, sid)
    url = f"{API}/{sid}/sections/solo/beats"
    res = world.client.get(url)
    assert res.status_code == 200 and res.json()["beats"] == [6.5]  # source seconds
    assert seen["start_s"] == 6.0 and seen["duration_s"] == 18.0  # 4 s margin each side
    assert seen["fit"] == (6.0, 120.0, "solo")
    assert res.headers["cache-control"] == "no-store"
    seen.clear()
    assert world.client.get(url).json()["beats"] == [6.5]
    assert seen == {}  # warm: a file read, no decode
    with Session(world.engine) as db:
        [row] = db.exec(select(CacheEntry).where(CacheEntry.kind == "beats")).all()
        assert row.blob_sha256 == SHA and row.rel_path.startswith("cache/beats/")


def test_beats_cache_key_follows_the_span_and_prior(world, monkeypatch) -> None:
    n = []
    monkeypatch.setattr(media, "decode_mono", lambda *a, **k: (np.zeros(10, np.float32), 22050))
    monkeypatch.setattr(beats_module, "fit_span", lambda *a, **k: n.append(1) or {"beats": []})
    sid = add_song(world, world.ada)
    _section(world, world.ada, sid)
    url = f"{API}/{sid}/sections/solo/beats"
    world.client.get(url)
    with Session(world.engine) as db:
        s = db.get(Song, sid)
        s.tempo_bpm = 90.0
        sec = db.exec(select(Section)).first()
        sec.end_s = 25.0
        db.commit()
    world.client.get(url)
    assert len(n) == 2  # a changed prior or span misses the cache


def test_beats_for_someone_elses_section_or_a_missing_one_is_404(world, monkeypatch) -> None:
    monkeypatch.setattr(media, "decode_mono", lambda *a, **k: (np.zeros(10, np.float32), 22050))
    sid = add_song(world, world.ada)
    share(world, world.ada, sid, world.bo)
    _section(world, world.ada, sid)
    assert world.client.get(f"{API}/{sid}/sections/nope/beats").status_code == 404
    world.as_("bo@example.com")  # a member, but "solo" is Ada's section, not Bo's
    assert world.client.get(f"{API}/{sid}/sections/solo/beats").status_code == 404


def test_beats_decode_failure_is_503(world, monkeypatch) -> None:
    from woodshed.errors import WoodshedError

    def boom(*a, **k):
        raise WoodshedError("no ffmpeg")

    monkeypatch.setattr(media, "decode_mono", boom)
    sid = add_song(world, world.ada)
    _section(world, world.ada, sid)
    res = world.client.get(f"{API}/{sid}/sections/solo/beats")
    assert res.status_code == 503 and res.json()["error"] == "unavailable"
