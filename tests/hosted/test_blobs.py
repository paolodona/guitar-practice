"""docs/09 task 1.6: streaming upload, content-addressed blob store, quota."""

from __future__ import annotations

import hashlib
import io
import math
import struct
import tracemalloc
import wave

import pytest
from sqlmodel import Session, select

from woodshed.hosted.db.models import AudioBlob, Song, User
from woodshed.hosted.errors import ApiError
from woodshed.hosted.storage.blobs import AudioInfo, NotAudio, stage_upload, used_bytes

UPLOAD = "/api/v1/songs"


def fake_probe(path) -> AudioInfo:
    """Stands in for ffprobe everywhere except `test_real_ffprobe_*`."""
    with open(path, "rb") as fh:
        if fh.read(8) == b"NOTAUDIO":
            raise NotAudio("no audio stream")
    return AudioInfo(ext="wav", duration_s=0.5, sample_rate=44100, channels=1)


def wav_bytes(freq: float = 440.0, seconds: float = 0.5) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(44100)
        n = int(44100 * seconds)
        w.writeframes(b"".join(
            struct.pack("<h", int(8000 * math.sin(2 * math.pi * freq * i / 44100)))
            for i in range(n)))
    return buf.getvalue()


@pytest.fixture
def client(make_client):
    return make_client(probe=fake_probe)


def post(client, data: bytes, name: str = "song.wav", **fields):
    return client.post(
        UPLOAD, files={"file": (name, data, "audio/wav")}, data=fields)


def tmp_is_empty(tmp_path) -> bool:
    d = tmp_path / "tmp"
    return not d.exists() or not any(d.iterdir())


def rows(engine, model):
    with Session(engine) as db:
        return db.exec(select(model)).all()


# ---- the happy path ------------------------------------------------------------------


def test_upload_creates_a_song_and_a_sharded_blob(client, engine, login, tmp_path) -> None:
    uid, _ = login(client)
    data = wav_bytes()
    sha = hashlib.sha256(data).hexdigest()
    res = post(client, data, title="My Song", artist="Someone", recording_tuning="E")
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["title"] == "My Song" and body["artist"] == "Someone"
    assert body["blob_sha8"] == sha[:8]
    path = tmp_path / "blobs" / sha[:2] / sha
    assert path.read_bytes() == data  # original bytes, untouched
    (blob,) = rows(engine, AudioBlob)
    assert (blob.sha256, blob.bytes, blob.ext, blob.analysis_state) == (
        sha, len(data), "wav", "pending")
    (song,) = rows(engine, Song)
    assert (song.owner_id, song.blob_sha256, song.recording_tuning) == (uid, sha, "E")
    assert tmp_is_empty(tmp_path)


def test_title_defaults_to_the_filename_stem(client, login) -> None:
    login(client)
    assert post(client, wav_bytes(), name="Take Five.wav").json()["title"] == "Take Five"


# ---- dedup and quota -------------------------------------------------------------------


def test_identical_bytes_from_two_users_share_one_file_and_charge_both(
    client, engine, login, tmp_path
) -> None:
    data = wav_bytes()
    uids = []
    for email in ("a@example.com", "b@example.com"):
        client.cookies.clear()
        uid, _ = login(client, email)
        uids.append(uid)
        assert post(client, data).status_code == 201
    assert len([p for p in (tmp_path / "blobs").rglob("*") if p.is_file()]) == 1
    assert len(rows(engine, AudioBlob)) == 1
    assert len(rows(engine, Song)) == 2
    with Session(engine) as db:
        assert [used_bytes(db, u) for u in uids] == [len(data), len(data)]
    assert tmp_is_empty(tmp_path)


def test_the_same_user_uploading_twice_is_charged_once(client, engine, login) -> None:
    uid, _ = login(client)
    data = wav_bytes()
    assert post(client, data).status_code == 201
    assert post(client, data).status_code == 201
    with Session(engine) as db:
        assert used_bytes(db, uid) == len(data)
    assert len(rows(engine, Song)) == 2


def test_soft_deleted_songs_stop_counting(client, engine, login) -> None:
    uid, _ = login(client)
    post(client, wav_bytes())
    with Session(engine) as db:
        song = db.exec(select(Song)).one()
        song.deleted_at = "2026-01-01T00:00:00Z"
        db.add(song)
        db.commit()
        assert used_bytes(db, uid) == 0


def test_over_quota_is_413_with_used_and_quota(client, engine, login, tmp_path) -> None:
    uid, _ = login(client)
    first, second = wav_bytes(440), wav_bytes(660)
    assert post(client, first).status_code == 201
    with Session(engine) as db:
        db.get(User, uid).upload_quota_bytes = len(first) + len(second) - 1
        db.commit()
    res = post(client, second)
    assert res.status_code == 413
    assert res.json() == {
        "error": "quota", "used": len(first), "quota": len(first) + len(second) - 1}
    assert len(rows(engine, Song)) == 1 and len(rows(engine, AudioBlob)) == 1
    assert tmp_is_empty(tmp_path)


def test_a_blob_you_already_hold_fits_even_at_the_quota(client, engine, login) -> None:
    uid, _ = login(client)
    data = wav_bytes()
    post(client, data)
    with Session(engine) as db:
        db.get(User, uid).upload_quota_bytes = len(data)
        db.commit()
    assert post(client, data).status_code == 201


# ---- size limit -----------------------------------------------------------------------


@pytest.mark.parametrize("extra", [4096, 3 * 1024 * 1024], ids=["streamed-count", "content-length"])
def test_over_max_upload_is_413_and_leaves_no_temp_file(
    make_client, login, engine, tmp_path, extra
):
    client = make_client(probe=fake_probe, max_upload_mb=1)
    login(client)
    res = post(client, b"\0" * (1024 * 1024 + extra))
    assert res.status_code == 413
    assert res.json()["error"] == "too_large"
    assert rows(engine, Song) == [] and rows(engine, AudioBlob) == []
    assert tmp_is_empty(tmp_path)
    assert not (tmp_path / "blobs").exists() or not list((tmp_path / "blobs").rglob("*.*"))


def test_stage_upload_enforces_the_limit_while_streaming(tmp_path) -> None:
    """No Content-Length to trust (chunked): the stream itself is counted."""
    tmp = tmp_path / "tmp"
    with pytest.raises(ApiError) as exc:
        stage_upload(io.BytesIO(b"x" * (3 * 1024 * 1024)), tmp, max_bytes=2 * 1024 * 1024)
    assert exc.value.status == 413
    assert not any(tmp.iterdir())


class _Zeros:
    """A file-like of `n` zero bytes that never holds more than one chunk."""

    def __init__(self, n: int) -> None:
        self.left = n

    def read(self, size: int = -1) -> bytes:
        size = self.left if size < 0 else min(size, self.left)
        self.left -= size
        return b"\0" * size


def test_a_90_mb_upload_streams_in_constant_memory(tmp_path) -> None:
    n = 90 * 1024 * 1024
    tracemalloc.start()
    try:
        tmp, sha, size = stage_upload(_Zeros(n), tmp_path / "tmp", max_bytes=95 * 1024 * 1024)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert size == n and tmp.stat().st_size == n
    assert peak < 8 * 1024 * 1024, f"peak {peak / 1e6:.1f} MB for a 90 MB upload"
    h = hashlib.sha256()
    z = _Zeros(n)
    while chunk := z.read(1 << 20):
        h.update(chunk)
    assert sha == h.hexdigest()


# ---- never trust the client ------------------------------------------------------------


def test_a_client_supplied_sha256_is_ignored(client, engine, login, tmp_path) -> None:
    login(client)
    data = wav_bytes()
    res = post(client, data, sha256="0" * 64)
    assert res.status_code == 201
    (blob,) = rows(engine, AudioBlob)
    assert blob.sha256 == hashlib.sha256(data).hexdigest()
    assert not (tmp_path / "blobs" / "00").exists()


def test_a_client_sha256_cannot_claim_someone_elses_blob(client, engine, login) -> None:
    """No 'I already have sha X' shortcut: bytes are always required and hashed."""
    login(client, "a@example.com")
    victim = wav_bytes(440)
    post(client, victim)
    client.cookies.clear()
    login(client, "b@example.com")
    res = client.post(UPLOAD, data={"sha256": hashlib.sha256(victim).hexdigest()})
    assert res.status_code in (400, 415)
    assert [s.owner_id for s in rows(engine, Song)].count(None) == 0
    assert len(rows(engine, Song)) == 1


NAMES = ["../../../evil.wav", "..\\..\\evil.wav", "/etc/passwd", "a/b/c.wav"]


@pytest.mark.parametrize("name", NAMES)
def test_a_traversal_in_the_filename_has_no_effect(client, login, tmp_path, name) -> None:
    login(client)
    data = wav_bytes()
    sha = hashlib.sha256(data).hexdigest()
    res = post(client, data, name=name)
    assert res.status_code == 201
    files = {p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file()}
    assert f"blobs/{sha[:2]}/{sha}" in files
    assert not any("evil" in f or "passwd" in f for f in files)
    assert "/" not in res.json()["title"] and "\\" not in res.json()["title"]


# ---- guards --------------------------------------------------------------------------


def test_signed_out_upload_is_401(client) -> None:
    assert post(client, wav_bytes()).status_code == 401


def test_an_agent_bearer_token_on_songs_is_401(client, login) -> None:
    _, token = login(client, kind="agent")
    res = client.post(
        UPLOAD, files={"file": ("a.wav", wav_bytes())},
        headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 401


def test_foreign_origin_upload_is_403(client, login) -> None:
    login(client)
    res = client.post(
        UPLOAD, files={"file": ("a.wav", wav_bytes())}, headers={"Origin": "https://evil.example"})
    assert res.status_code == 403


def test_missing_file_is_400(client, login) -> None:
    login(client)
    res = client.post(UPLOAD, files={"title": (None, "x")})
    assert res.status_code == 400 and res.json()["error"] == "file_required"


def test_not_audio_is_415_and_cleans_up(client, engine, login, tmp_path) -> None:
    login(client)
    res = post(client, b"NOTAUDIO and some more text", name="notes.mp3")
    assert res.status_code == 415 and res.json()["error"] == "not_audio"
    assert rows(engine, Song) == [] and rows(engine, AudioBlob) == []
    assert tmp_is_empty(tmp_path)
    assert not [p for p in (tmp_path / "blobs").rglob("*") if p.is_file()]


# ---- the real ffprobe (the one assertion that needs the binary) ---------------------------


def _ffprobe_or_skip() -> None:
    from woodshed.errors import WoodshedError
    from woodshed.tools import locate_tool

    try:
        locate_tool("ffprobe")
    except WoodshedError:
        pytest.skip("ffprobe is not on PATH (install ffmpeg); real audio check not exercised")


def test_real_ffprobe_accepts_wav_and_rejects_text(make_client, login, engine, tmp_path) -> None:
    _ffprobe_or_skip()
    client = make_client()  # default probe: real ffprobe via subprocess
    login(client)
    ok = post(client, wav_bytes(seconds=0.5), name="whatever.bin")
    assert ok.status_code == 201, ok.text
    (blob,) = rows(engine, AudioBlob)
    assert blob.ext == "wav" and blob.sample_rate == 44100 and blob.channels == 1
    assert blob.duration_s == pytest.approx(0.5, abs=0.01)
    bad = post(client, b"this is a text file, not audio\n" * 50, name="song.mp3")
    assert bad.status_code == 415
    png = post(client, b"\x89PNG\r\n\x1a\n" + b"\0" * 64, name="art.wav")
    assert png.status_code == 415
    assert tmp_is_empty(tmp_path)
