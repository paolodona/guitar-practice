"""docs/09 tasks 6.2 and 6.3: `woodshed migrate-local` (+ `--verify`) and `GET /export`,
against a FIXTURE repo built in tmp_path and a TestClient server. Nothing here reads, uploads
or even names the owner's real songs, setlists or ledger.
"""

from __future__ import annotations

import hashlib
import io
import zipfile
from types import SimpleNamespace

import httpx
import pytest
from migration_fixture import build_repo, wav_probe
from sqlmodel import Session, func, select

from woodshed import cli, ledger, migrate
from woodshed.errors import WoodshedError
from woodshed.hosted.db import models
from woodshed.manifest import (
    Setlist,
    SetlistEntry,
    load_setlist,
    load_song,
    save_setlist,
    save_song,
)
from woodshed.migrate import Hosted

SERVER = "https://testserver"


@pytest.fixture
def world(make_client, login, tmp_path, engine):
    repo = build_repo(tmp_path / "repo")
    client = make_client(probe=wav_probe)
    uid, token = login(client, kind="cli")
    return SimpleNamespace(repo=repo, client=client, uid=uid, token=token, engine=engine,
                           hosted=Hosted(client, token, SERVER), tmp=tmp_path)


def count(engine, model) -> int:
    with Session(engine) as db:
        return db.exec(select(func.count()).select_from(model)).one()


def sha(path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def lf(data: bytes) -> bytes:
    """The local ledger is CRLF on Windows (text-mode append); the export is always LF."""
    return data.replace(b"\r\n", b"\n")


def export_zip(world) -> dict[str, bytes]:
    r = world.client.get("/api/v1/export", headers={"Authorization": f"Bearer {world.token}"})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/zip"
    assert "attachment" in r.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(r.content)) as z:
        return {n: z.read(n) for n in z.namelist()}


# 6.2 migrate ------------------------------------------------------------------------------


def test_migrate_then_verify_matches_exactly(world) -> None:
    report = migrate.migrate_local(world.repo, world.hosted)
    ledger_len = len(list(ledger.read(world.repo)))
    assert (report.songs_created, report.songs_existing) == (3, 0)
    assert report.audio_uploaded == 2 and report.needs_audio == ["gamma"]
    assert report.setlists == 1 and report.skipped_entries == {}
    assert (report.reps_sent, report.reps_inserted, report.reps_duplicate) == (
        ledger_len, ledger_len, 0)
    assert report.tombstones == ["lost-song"]

    result = migrate.verify(world.repo, world.hosted)
    assert result.mismatches == []
    assert (result.songs, result.sections, result.reps) == (3, 4, ledger_len)


def test_the_verification_is_not_vacuous(world) -> None:
    """The numbers being compared really moved: a retraction, an unclean pass and nested
    sections all feed them."""
    migrate.migrate_local(world.repo, world.hosted)
    remote = world.hosted.call("GET", "/import/summary", "x")
    alpha = remote["songs"]["alpha"]
    assert 0.0 < alpha["readiness"] < 1.0
    assert alpha["sections"]["solo"] == {"passes": 6, "cleans": 5, "minutes": pytest.approx(0.9)}
    assert alpha["sections"]["lick"]["cleans"] == 3
    assert remote["songs"]["lost-song"]["totals"]["passes"] == 2  # 3 reps, one retracted


def test_a_rerun_changes_no_counts_and_re_uploads_no_audio(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    before = {m: count(world.engine, m) for m in (
        models.Song, models.Section, models.Cue, models.Rep, models.Setlist,
        models.SetlistEntry, models.AudioBlob)}
    again = migrate.migrate_local(world.repo, world.hosted)
    assert again.songs_created == 0 and again.songs_existing == 3
    assert again.audio_uploaded == 0  # the server already holds those exact bytes
    assert again.reps_inserted == 0 and again.reps_duplicate == again.reps_sent > 0
    assert again.tombstones == []
    after = {m: count(world.engine, m) for m in before}
    assert after == before
    assert migrate.verify(world.repo, world.hosted).ok


def test_the_local_files_are_only_read(world) -> None:
    files = [p for p in world.repo.root.rglob("*") if p.is_file()]
    before = {p: p.read_bytes() for p in files}
    migrate.migrate_local(world.repo, world.hosted)
    migrate.verify(world.repo, world.hosted)
    assert {p for p in world.repo.root.rglob("*") if p.is_file()} == set(files)
    assert {p: p.read_bytes() for p in files} == before


def test_audio_lands_byte_for_byte_under_the_yaml_hash(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    for slug in ("alpha", "beta"):
        song = load_song(world.repo.song_dir(slug) / "song.yaml")
        blob = world.tmp / "blobs" / song.recording.sha256[:2] / song.recording.sha256
        assert sha(blob) == song.recording.sha256
        assert blob.read_bytes() == (world.repo.song_dir(slug) / song.recording.file).read_bytes()


def test_a_ledger_that_was_practised_on_the_server_since_fails_verify_with_a_hint(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    with Session(world.engine) as db:
        alpha = db.exec(select(models.Song).where(models.Song.legacy_slug == "alpha")).one()
        db.add(models.Rep(id="late-1", user_id=world.uid, song_id=alpha.id, section_key="lick",
                          t="2026-12-20T10:00:00Z", speed=100.0, pass_=1, clean=1, loop_s=5.0,
                          source="ui"))
        db.commit()
    result = migrate.verify(world.repo, world.hosted)
    assert not result.ok
    text = "\n".join(result.mismatches)
    assert "rep lines" in text and "alpha/lick" in text and "since migrating" in text


def test_verify_catches_a_missing_section_and_a_missing_song(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    with Session(world.engine) as db:
        db.delete(db.exec(select(models.Section).where(models.Section.key == "lick")).one())
        gamma = db.exec(select(models.Song).where(models.Song.legacy_slug == "gamma")).one()
        gamma.legacy_slug = None  # the server no longer knows that slug
        db.add(gamma)
        db.commit()
    text = "\n".join(migrate.verify(world.repo, world.hosted).mismatches)
    assert "alpha/lick: section missing" in text and "gamma: not on the server" in text


def test_a_hash_that_differs_from_the_yaml_stops_before_sending_anything(world) -> None:
    path = world.repo.song_dir("alpha") / "audio" / "alpha.wav"
    path.write_bytes(path.read_bytes() + b"\0")  # a re-rip: other bytes, same song.yaml
    with pytest.raises(WoodshedError) as err:
        migrate.migrate_local(world.repo, world.hosted)
    assert "'alpha'" in str(err.value) and "Nothing was sent" in str(err.value)
    assert count(world.engine, models.Song) == 0 and count(world.engine, models.Rep) == 0


def test_an_unresolved_capture_session_refuses(world) -> None:
    from woodshed import capture_session
    from woodshed.capture import Segment

    raw = world.repo.capture_dir / "20260101-000000.wav"
    raw.parent.mkdir(parents=True)
    raw.write_bytes(b"raw")
    capture_session.start_session(world.repo, raw, [Segment(0, 48000, 48000)])
    with pytest.raises(WoodshedError) as err:
        migrate.migrate_local(world.repo, world.hosted)
    assert "capture" in str(err.value) and "unresolved" in str(err.value)
    assert count(world.engine, models.Song) == 0


def test_a_corrupt_ledger_line_is_named_not_dropped(world) -> None:
    ledger_path = world.repo.ledger_path()
    with open(ledger_path, "a", encoding="utf-8") as f:
        f.write("{this is not json\n")
    with pytest.raises(WoodshedError) as err:
        migrate.migrate_local(world.repo, world.hosted)
    assert "line" in str(err.value) and "--skip-corrupt" in str(err.value)
    assert count(world.engine, models.Rep) == 0
    report = migrate.migrate_local(world.repo, world.hosted, skip_corrupt=True)
    assert len(report.skipped_lines) == 1
    assert count(world.engine, models.Rep) == len(list(ledger.read(world.repo)))
    assert migrate.verify(world.repo, world.hosted).ok  # the bad line stays in the file only


def test_a_setlist_entry_naming_a_missing_song_is_reported(world) -> None:
    save_setlist(Setlist(name="Gig", tuning="Eb standard",
                         songs=[SetlistEntry(slug="alpha", shift=-1),
                                SetlistEntry(slug="nowhere")]),
                 world.repo.setlists_dir / "gig.yaml")
    report = migrate.migrate_local(world.repo, world.hosted)
    assert report.skipped_entries == {"gig": ["nowhere"]}
    assert count(world.engine, models.SetlistEntry) == 1


def test_the_setlist_import_carries_shifts_and_the_reps_get_their_setlist(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    with Session(world.engine) as db:
        setlist = db.exec(select(models.Setlist)).one()
        shifts = {db.get(models.Song, e.song_id).legacy_slug: e.default_shift for e in
                  db.exec(select(models.SetlistEntry))}
        tagged = db.exec(select(func.count()).select_from(models.Rep).where(
            models.Rep.setlist_id == setlist.id)).one()
    assert shifts == {"alpha": -1, "beta": None, "gamma": 0}
    assert tagged == sum(1 for r in ledger.read(world.repo) if r.setlist == "gig")


def test_an_unreachable_server_is_one_actionable_error(tmp_path) -> None:
    def boom(request):
        raise httpx.ConnectError("no route", request=request)

    client = httpx.Client(base_url=SERVER, transport=httpx.MockTransport(boom))
    repo = build_repo(tmp_path / "repo")
    with pytest.raises(WoodshedError) as err:
        migrate.migrate_local(repo, Hosted(client, "tok", SERVER))
    assert "could not reach" in str(err.value) and "safe to repeat" in str(err.value)


def test_a_refused_token_says_how_to_get_a_new_one(world) -> None:
    with pytest.raises(WoodshedError) as err:
        migrate.migrate_local(world.repo, Hosted(world.client, "not-a-token", SERVER))
    assert "pairing code" in str(err.value)


def test_plain_http_is_refused_except_for_localhost() -> None:
    for bad in ("http://practice.example.com", "ftp://x", "practice.example.com", ""):
        with pytest.raises(WoodshedError):
            migrate.check_server_url(bad)
    assert migrate.check_server_url("https://practice.example.com/") == \
        "https://practice.example.com"
    assert migrate.check_server_url("http://localhost:8080") == "http://localhost:8080"
    assert migrate.check_server_url("http://127.0.0.1:8080") == "http://127.0.0.1:8080"


# 6.3 export + round trip ------------------------------------------------------------------


def canonical_song(tmp_path, repo, slug) -> bytes:
    """The bytes the local tool itself writes for that song: its own normal form."""
    out = tmp_path / f"canon-{slug}.yaml"
    save_song(load_song(repo.song_dir(slug) / "song.yaml"), out)
    return out.read_bytes()


def test_round_trip_import_then_export_is_byte_identical_to_the_repo(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    files = export_zip(world)
    assert sorted(files) == [
        "practice/reps.jsonl", "setlists/gig.yaml", "songs/alpha/song.yaml",
        "songs/beta/song.yaml", "songs/gamma/song.yaml"]  # no audio, no tombstone, no cache
    for slug in ("alpha", "beta", "gamma"):
        assert files[f"songs/{slug}/song.yaml"] == canonical_song(world.tmp, world.repo, slug)
    gig = world.tmp / "canon-gig.yaml"
    save_setlist(load_setlist(world.repo.setlists_dir / "gig.yaml"), gig)
    assert files["setlists/gig.yaml"] == gig.read_bytes()
    # The ledger: the same lines, the same order, tombstoned slug and setlist tag included.
    assert files["practice/reps.jsonl"] == lf(world.repo.ledger_path().read_bytes())


def test_the_exported_files_load_with_the_unchanged_local_tools(world, tmp_path) -> None:
    from woodshed.library import Repo

    migrate.migrate_local(world.repo, world.hosted)
    out = tmp_path / "exported"
    for name, data in export_zip(world).items():
        (out / name).parent.mkdir(parents=True, exist_ok=True)
        (out / name).write_bytes(data)
    exported = Repo(root=out)
    assert exported.list_songs() == ["alpha", "beta", "gamma"] and exported.list_setlists() == [
        "gig"]
    for slug in exported.list_songs():
        assert load_song(exported.song_dir(slug) / "song.yaml").model_dump() == load_song(
            world.repo.song_dir(slug) / "song.yaml").model_dump()
    assert list(ledger.read(exported)) == list(ledger.read(world.repo))
    assert b"\r" not in (out / "practice" / "reps.jsonl").read_bytes()


def test_the_documented_differences_and_only_those(world, tmp_path) -> None:
    """Comments vanish, sections come back in (start_s, -duration) order, a bare-string
    setlist entry is written as a mapping, and `setlists/<slugify(name)>.yaml` names the file.
    Everything else is the same."""
    path = world.repo.song_dir("alpha") / "song.yaml"
    song = load_song(path)
    song.sections = [song.sections[2], song.sections[0], song.sections[1]]  # lick, whole, solo
    save_song(song, path)
    path.write_text("# a comment the database cannot keep\n" + path.read_text(encoding="utf-8"),
                    encoding="utf-8")
    (world.repo.setlists_dir / "gig.yaml").write_text(
        "name: The Gig\ntuning: Eb standard\nvenue: ''\n"
        "songs:\n- alpha\n- {slug: beta, shift: 0}\n",
        encoding="utf-8")
    migrate.migrate_local(world.repo, world.hosted)
    files = export_zip(world)

    got = files["songs/alpha/song.yaml"].decode("utf-8")
    assert "#" not in got
    exported = load_song_text(tmp_path, got)
    assert [s.id for s in exported.sections] == ["whole-song", "solo", "lick"]
    assert exported.model_dump() == {
        **song.model_dump(), "sections": [s.model_dump() for s in exported.sections]}
    assert sorted(s.id for s in song.sections) == sorted(s.id for s in exported.sections)

    assert "setlists/gig.yaml" not in files and "setlists/the-gig.yaml" in files
    sl = load_setlist_text(tmp_path, files["setlists/the-gig.yaml"].decode("utf-8"))
    assert [(e.slug, e.shift) for e in sl.songs] == [("alpha", None), ("beta", 0)]
    # the reps' setlist tag follows the re-derived file slug
    assert b'"setlist":"the-gig"' in files["practice/reps.jsonl"]
    assert b'"setlist":"gig"' not in files["practice/reps.jsonl"]


def load_song_text(tmp_path, text):
    p = tmp_path / "x-song.yaml"
    p.write_text(text, encoding="utf-8")
    return load_song(p)


def load_setlist_text(tmp_path, text):
    p = tmp_path / "x-setlist.yaml"
    p.write_text(text, encoding="utf-8")
    return load_setlist(p)


def test_export_is_my_data_only(world, make_client, login) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    other = make_client(probe=wav_probe)
    login(other, "bea@example.com")
    _, bea_token = login(other, "bea@example.com", kind="cli")
    r = other.get("/api/v1/export", headers={"Authorization": f"Bearer {bea_token}"})
    assert r.status_code == 200
    with zipfile.ZipFile(io.BytesIO(r.content)) as z:
        assert z.namelist() == ["practice/reps.jsonl"]
        assert z.read("practice/reps.jsonl") == b""


def test_export_wants_a_signed_in_user(world, make_client) -> None:
    assert make_client().get("/api/v1/export").status_code == 401
    anon = make_client()
    assert anon.get("/api/v1/export", headers={"Authorization": "Bearer nope"}).status_code == 401


def test_export_works_from_a_browser_session_too(world, make_client, login) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    browser = make_client(probe=wav_probe)
    login(browser)  # the same user, by email, with a cookie session
    r = browser.get("/api/v1/export")
    assert r.status_code == 200 and "songs/alpha/song.yaml" in zipfile.ZipFile(
        io.BytesIO(r.content)).namelist()


def test_a_song_made_on_the_server_exports_under_a_title_slug(world, login) -> None:
    login(world.client)  # cookie for the same user
    made = world.client.post("/api/v1/songs", json={"title": "Made Online! (Live)",
                                                    "artist": "Me"})
    assert made.status_code == 201, made.text
    sid = made.json()["id"]
    with Session(world.engine) as db:
        db.add(models.Rep(id="web-1", user_id=world.uid, song_id=sid, section_key="x",
                          t="2026-12-20T10:00:00Z", speed=80.0, pass_=1, clean=0, loop_s=3.0,
                          source="ui"))
        db.commit()
    files = export_zip(world)
    assert "songs/made-online-live/song.yaml" in files
    assert b'"song":"made-online-live"' in files["practice/reps.jsonl"]


def test_a_soft_deleted_song_keeps_its_reps_but_loses_its_yaml(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    with Session(world.engine) as db:
        beta = db.exec(select(models.Song).where(models.Song.legacy_slug == "beta")).one()
        beta.deleted_at = models.now_iso()
        db.add(beta)
        db.commit()
    files = export_zip(world)
    assert "songs/beta/song.yaml" not in files
    assert files["practice/reps.jsonl"] == lf(world.repo.ledger_path().read_bytes())
    gig = load_setlist_text(world.tmp, files["setlists/gig.yaml"].decode("utf-8"))
    assert [e.slug for e in gig.songs] == ["alpha", "gamma"]


def test_the_owners_override_is_what_the_export_writes_for_shift(world) -> None:
    migrate.migrate_local(world.repo, world.hosted)
    with Session(world.engine) as db:
        setlist = db.exec(select(models.Setlist)).one()
        beta = db.exec(select(models.Song).where(models.Song.legacy_slug == "beta")).one()
        db.add(models.UserEntryOverride(user_id=world.uid, setlist_id=setlist.id,
                                        song_id=beta.id, shift=-3))
        db.commit()
    gig = load_setlist_text(world.tmp, export_zip(world)["setlists/gig.yaml"].decode("utf-8"))
    assert {e.slug: e.shift for e in gig.songs} == {"alpha": -1, "beta": -3, "gamma": 0}


# the real ffprobe ---------------------------------------------------------------------------


def test_migration_with_the_real_ffprobe(make_client, login, tmp_path) -> None:
    from woodshed.tools import locate_tool

    try:
        locate_tool("ffprobe")
    except WoodshedError:
        pytest.skip("ffprobe is not on PATH (install ffmpeg); the real-probe migration is not run")
    repo = build_repo(tmp_path / "repo")
    client = make_client()  # the default probe: real ffprobe, in a subprocess
    _, token = login(client, kind="cli")
    hosted = Hosted(client, token, SERVER)
    migrate.migrate_local(repo, hosted)
    assert migrate.verify(repo, hosted).ok
    files = export_zip(SimpleNamespace(client=client, token=token))
    assert files["songs/alpha/song.yaml"] == canonical_song(tmp_path, repo, "alpha")


# the command line -------------------------------------------------------------------------


@pytest.fixture
def at_repo(world, monkeypatch):
    monkeypatch.chdir(world.repo.root)
    monkeypatch.setenv(migrate.TOKEN_ENV, world.token)
    monkeypatch.setattr(migrate, "connect", lambda server, token: Hosted(
        world.client, token, migrate.check_server_url(server)))
    return world


def test_cli_migrate_then_verify(at_repo, capsys) -> None:
    assert cli.main(["migrate-local", "--server", SERVER]) == 0
    out = capsys.readouterr().out
    assert "3 created" in out and "tombstoned" in out and "lost-song" in out
    assert "needs audio" in out and "gamma" in out
    assert "--verify" in out
    assert cli.main(["migrate-local", "--server", SERVER, "--verify"]) == 0
    assert "verified: 3 song(s), 4 section(s)" in capsys.readouterr().out
    # idempotent from the command line, too
    assert cli.main(["migrate-local", "--server", SERVER]) == 0
    assert "0 new" in capsys.readouterr().out


def test_cli_verify_failure_is_one_actionable_error_with_exit_2(at_repo, capsys) -> None:
    # Nothing migrated yet: every song is missing on the server.
    assert cli.main(["migrate-local", "--server", SERVER, "--verify"]) == 2
    err = capsys.readouterr().err
    assert err.startswith("woodshed: verify FAILED") and "not on the server" in err
    assert "safe to repeat" in err


def test_cli_refuses_plain_http_before_asking_for_a_secret(world, monkeypatch, capsys) -> None:
    monkeypatch.chdir(world.repo.root)
    monkeypatch.setattr("builtins.input", lambda *_: pytest.fail("asked for a code"))
    assert cli.main(["migrate-local", "--server", "http://practice.example.com"]) == 2
    assert "https" in capsys.readouterr().err


def test_cli_without_a_token_or_code_says_what_to_do(world, monkeypatch, capsys) -> None:
    monkeypatch.chdir(world.repo.root)
    monkeypatch.delenv(migrate.TOKEN_ENV, raising=False)
    monkeypatch.setattr("builtins.input", lambda *_: "")
    assert cli.main(["migrate-local", "--server", SERVER]) == 2
    err = capsys.readouterr().err
    assert "pairing code" in err and "$env:WOODSHED_CLI_TOKEN" in err


def test_cli_trades_a_pairing_code_for_a_token_held_in_memory(world, monkeypatch, capsys) -> None:
    monkeypatch.chdir(world.repo.root)
    monkeypatch.delenv(migrate.TOKEN_ENV, raising=False)
    paired = []
    monkeypatch.setattr(migrate, "pair", lambda server, code: paired.append(code) or world.token)
    monkeypatch.setattr(migrate, "connect", lambda server, token: Hosted(
        world.client, token, server))
    assert cli.main(["migrate-local", "--server", SERVER, "--code", "ABCD-EFGH"]) == 0
    assert paired == ["ABCD-EFGH"]
    assert world.token not in capsys.readouterr().out


def test_pairing_posts_the_cli_kind(monkeypatch) -> None:
    seen = {}

    def fake_post(url, **kw):
        seen.update(url=url, **kw)
        return httpx.Response(200, json={"token": "T"})

    monkeypatch.setattr(httpx, "post", fake_post)
    assert migrate.pair(SERVER, " ABCD-EFGH ") == "T"
    assert seen["url"] == f"{SERVER}/api/v1/auth/pair"
    assert seen["json"] == {"code": "ABCD-EFGH", "label": "migrate-local", "kind": "cli"}
    monkeypatch.setattr(httpx, "post", lambda url, **kw: httpx.Response(404, json={}))
    with pytest.raises(WoodshedError) as err:
        migrate.pair(SERVER, "X")
    assert "pairing code" in str(err.value)


def test_cli_help_is_powershell_friendly() -> None:
    import argparse

    parser = cli.build_parser()
    sub = next(a for a in parser._actions if isinstance(a, argparse._SubParsersAction))
    text = sub.choices["migrate-local"].format_help()
    assert "$env:WOODSHED_CLI_TOKEN" in text and "&&" not in text and "--verify" in text
    assert "migrate-local" in parser.format_help()
