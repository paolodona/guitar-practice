"""`woodshed migrate-local`: the one-off move from the file repo to the hosted server
(docs/09 section 8, task 6.2).

This is the CLIENT half. It reads `songs/`, `setlists/` and `practice/reps.jsonl` with the
unchanged local loaders and sends them to the server's `/import/*` endpoints; the rules about
what the server keeps are in `woodshed.hosted.importing`. It never writes to the repo and it
never deletes anything: the local files stay exactly as they were, and `practice/reps.jsonl`
is read once, line by line, and never rewritten (CLAUDE.md's ledger invariant).

The order is fixed by what refers to what: songs, then setlists (entries name songs), then
reps (they name songs, and a rep's `setlist` tag is mapped onto the setlist just created).
Everything is idempotent on the server, so a run that dies half way is simply run again.

Two things are checked BEFORE a single byte is sent, so a mistake costs nothing:

* every song's audio file hashes to the `sha256` in its `song.yaml` (a section is a position
  in those exact bytes; the server stores them untouched and compares again on arrival);
* the ledger parses completely: a corrupt line is named, never silently left behind, because
  "no line is dropped" is the point (`--skip-corrupt` says so out loud).

`verify` is the other half of the promise: it re-derives each song's readiness and each
section's totals locally, with `practice.py` and `ledger.py` over the files, and compares them
with what the server computes from the rows it holds (`GET /import/summary`, which is the
progress route's own arithmetic). Equal to within 1e-9 for ratios, exact for counts, and the
server's rep count must equal the file's line count.

The token (from a pairing code, or an environment variable) lives in memory only: this module
never writes it anywhere.
"""

from __future__ import annotations

import json
import math
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx

from woodshed import ledger, practice
from woodshed.errors import WoodshedError
from woodshed.library import Repo
from woodshed.manifest import hash_file, load_setlist, load_song

API = "/api/v1"
BATCH = 1000
TOLERANCE = 1e-9
TOKEN_ENV = "WOODSHED_CLI_TOKEN"
_LOOPBACK = {"localhost", "127.0.0.1", "::1", "[::1]"}


# transport --------------------------------------------------------------------------------


@dataclass
class Hosted:
    """A client plus the bearer token. `client` is anything shaped like `httpx.Client`
    (the tests hand in a Starlette TestClient)."""

    client: Any
    token: str = field(repr=False)
    server: str = ""

    def call(self, method: str, path: str, what: str, **kwargs: Any) -> Any:
        headers = {**kwargs.pop("headers", {}), "Authorization": f"Bearer {self.token}"}
        try:
            response = self.client.request(method, f"{API}{path}", headers=headers, **kwargs)
        except httpx.HTTPError as exc:
            raise WoodshedError(
                f"{what}: could not reach {self.server or 'the server'} ({exc}). "
                "Check --server and your connection, then run the same command again; "
                "an import that stopped half way is safe to repeat."
            ) from exc
        if response.status_code == 401:
            raise WoodshedError(
                f"{what}: the server did not accept the token. Make a new CLI pairing code in "
                "Settings -> Devices and run the command again."
            )
        if response.status_code >= 400:
            try:
                body = response.json()
            except ValueError:
                body = response.text[:200]
            raise ServerRefused(what, response.status_code, body)
        return response.json()


class ServerRefused(WoodshedError):
    def __init__(self, what: str, status: int, body: Any) -> None:
        super().__init__(f"{what}: the server answered {status} {body}")
        self.what, self.status, self.body = what, status, body


def check_server_url(server: str) -> str:
    """https only, except for a loopback address (a bearer token must not cross the network
    in the clear)."""
    parts = urlsplit(server.strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise WoodshedError(
            f"--server {server!r} is not a URL. Use the full address, "
            "e.g. --server https://practice.example.com"
        )
    if parts.scheme == "http" and (parts.hostname or "") not in _LOOPBACK:
        raise WoodshedError(
            f"--server {server!r} is plain http. The pairing token would cross the network "
            "unencrypted; use https:// (plain http is allowed only for localhost)."
        )
    return f"{parts.scheme}://{parts.netloc}"


def connect(server: str, token: str) -> Hosted:
    base = check_server_url(server)
    client = httpx.Client(base_url=base, timeout=httpx.Timeout(600.0, connect=15.0))
    return Hosted(client, token, base)


def pair(server: str, code: str, label: str = "migrate-local") -> str:
    """Trade a CLI pairing code (made in Settings) for a bearer token, held in memory only."""
    base = check_server_url(server)
    try:
        response = httpx.post(f"{base}{API}/auth/pair", timeout=30.0,
                              json={"code": code.strip(), "label": label, "kind": "cli"})
    except httpx.HTTPError as exc:
        raise WoodshedError(f"could not reach {base} to pair ({exc}). Check --server.") from exc
    if response.status_code != 200 or "token" not in response.json():
        raise WoodshedError(
            f"the server refused that pairing code (HTTP {response.status_code}). Codes are "
            "single-use and short-lived: make a new CLI code in Settings -> Devices."
        )
    return str(response.json()["token"])


# reading the repo -------------------------------------------------------------------------


@dataclass
class Plan:
    """What `migrate_local` found on disk, checked and ready to send."""

    songs: list[str]
    audio: dict[str, Path]
    no_audio: list[str]
    setlists: list[str]
    ledger_lines: list[dict]
    skipped_lines: list[int]


def _check_capture(repo: Repo) -> None:
    from woodshed.capture_session import current_session

    session = current_session(repo)
    if session is not None and session.pending:
        raise WoodshedError(
            f"capture/ still has {len(session.pending)} unresolved segment(s) from "
            f"{session.raw_path.name}. A raw capture is real, unrepeatable audio and is not "
            "migrated. Bind or discard each segment first (`woodshed capture-bind <index> "
            '"<title>"`), then run migrate-local again.'
        )


def read_ledger(repo: Repo, *, skip_corrupt: bool) -> tuple[list[dict], list[int]]:
    """The ledger as the raw dicts on disk, in file order, plus the numbers of any lines the
    local tool could not parse (the same test `ledger.read` applies)."""
    path = repo.ledger_path()
    lines: list[dict] = []
    bad: list[int] = []
    if path.exists():
        with open(path, encoding="utf-8") as f:
            for number, raw in enumerate(f, start=1):
                text = raw.strip()
                if not text:
                    continue
                try:
                    data = json.loads(text)
                    ledger._rep_from_dict(data)
                except (json.JSONDecodeError, KeyError, TypeError, ValueError):
                    bad.append(number)
                    continue
                lines.append(data)
    if bad and not skip_corrupt:
        shown = ", ".join(str(n) for n in bad[:10]) + (" ..." if len(bad) > 10 else "")
        raise WoodshedError(
            f"{path.name} has {len(bad)} line(s) the tool cannot read (line {shown}). Nothing "
            "was sent. Fix or remove them by hand, or pass --skip-corrupt to leave exactly "
            "those lines behind (they stay in the file either way)."
        )
    return lines, bad


def plan(repo: Repo, *, skip_corrupt: bool = False) -> Plan:
    _check_capture(repo)
    songs = repo.list_songs()
    audio: dict[str, Path] = {}
    missing: list[str] = []
    for slug in songs:
        song = load_song(repo.song_dir(slug) / "song.yaml")
        path = repo.song_dir(slug) / song.recording.file
        if not song.recording.file or not path.is_file():
            missing.append(slug)
            continue
        actual = hash_file(path)
        if actual != song.recording.sha256:
            raise WoodshedError(
                f"song {slug!r}: {song.recording.file} hashes to {actual[:12]}... but song.yaml "
                f"records {song.recording.sha256[:12] or '(nothing)'}... -- the file was replaced "
                "since its sections were drawn, so they may not line up. Nothing was sent. "
                f"Check the file, or re-bind it with `woodshed add`, then run this again."
            )
        audio[slug] = path
    lines, bad = read_ledger(repo, skip_corrupt=skip_corrupt)
    return Plan(songs=songs, audio=audio, no_audio=missing, setlists=repo.list_setlists(),
                ledger_lines=lines, skipped_lines=bad)


# migrate ----------------------------------------------------------------------------------


@dataclass
class Report:
    songs_created: int = 0
    songs_existing: int = 0
    audio_uploaded: int = 0
    needs_audio: list[str] = field(default_factory=list)
    audio_differs: list[str] = field(default_factory=list)
    setlists: int = 0
    skipped_entries: dict[str, list[str]] = field(default_factory=dict)
    reps_sent: int = 0
    reps_inserted: int = 0
    reps_duplicate: int = 0
    tombstones: list[str] = field(default_factory=list)
    skipped_lines: list[int] = field(default_factory=list)


def _batches(items: list[dict], size: int) -> Iterator[list[dict]]:
    for i in range(0, len(items), size):
        yield items[i:i + size]


def migrate_local(
    repo: Repo, hosted: Hosted, *, skip_corrupt: bool = False,
    say: Callable[[str], None] = lambda _msg: None,
) -> Report:
    work = plan(repo, skip_corrupt=skip_corrupt)
    report = Report(skipped_lines=work.skipped_lines)

    for slug in work.songs:
        song = load_song(repo.song_dir(slug) / "song.yaml")
        meta = {"song": song.model_dump(mode="json")}
        what = f"song {slug!r}"
        try:
            # Metadata first. If the server already holds this exact audio, no byte is re-sent.
            got = hosted.call("POST", "/import/song", what, json=meta)
            if got["created"]:
                report.songs_created += 1
            else:
                report.songs_existing += 1
            if got["needs_audio"] and slug in work.audio:
                path = work.audio[slug]
                say(f"  {slug}: uploading {path.name} ({path.stat().st_size / 1e6:.1f} MB)")
                with open(path, "rb") as fh:
                    got = hosted.call("POST", "/import/song", what,
                                      data={"meta": json.dumps(meta)},
                                      files={"file": (path.name, fh,
                                                      "application/octet-stream")})
                report.audio_uploaded += 1
        except ServerRefused as exc:
            error = exc.body.get("error") if isinstance(exc.body, dict) else None
            if error == "sha_mismatch":
                raise WoodshedError(
                    f"song {slug!r}: the server received different bytes than song.yaml "
                    "describes (hash mismatch). Nothing of this song was stored. Check the "
                    "audio file, then run the command again."
                ) from exc
            if error == "audio_differs":
                raise WoodshedError(
                    f"song {slug!r}: the server already holds different audio for this song, "
                    "and sections are positions in the exact bytes. Replace the audio on the "
                    "server in the web app (or delete that song there) before re-importing."
                ) from exc
            if error == "quota":
                raise WoodshedError(
                    f"song {slug!r}: the server's upload quota is full ({exc.body}). Ask the "
                    "admin to raise it, then run the command again; finished songs are kept."
                ) from exc
            raise
        if got["needs_audio"]:
            report.needs_audio.append(slug)
        if got.get("audio_matches") is False:
            report.audio_differs.append(slug)
        say(f"  {slug}: {'created' if got['created'] else 'already there'}"
            f"{', needs audio' if got['needs_audio'] else ''}")

    setlist_ids: dict[str, str] = {}
    for slug in work.setlists:
        got = hosted.call("POST", "/import/setlist", f"setlist {slug!r}", json={
            "slug": slug, "setlist": load_setlist(repo.setlists_dir / f"{slug}.yaml")
            .model_dump(mode="json")})
        setlist_ids[slug] = got["id"]
        report.setlists += 1
        if got["skipped"]:
            report.skipped_entries[slug] = got["skipped"]
        say(f"  setlist {slug}: {'created' if got['created'] else 'already there'}")

    for number, batch in enumerate(_batches(work.ledger_lines, BATCH), start=1):
        got = hosted.call("POST", "/import/reps", f"reps batch {number}",
                          json={"reps": batch, "setlist_ids": setlist_ids})
        if got["conflicts"]:
            raise WoodshedError(
                f"{len(got['conflicts'])} rep id(s) already belong to a different account "
                f"(first: {got['conflicts'][0]}). Nothing of theirs was touched. Use the "
                "pairing code of the account the ledger was meant for, or ask the server's "
                "admin; the ids are uuids, so this means the file was imported elsewhere."
            )
        report.reps_sent += got["received"]
        report.reps_inserted += got["inserted"]
        report.reps_duplicate += got["duplicates"]
        report.tombstones += [t for t in got["tombstones"] if t not in report.tombstones]
        say(f"  reps batch {number}: {got['inserted']} new, {got['duplicates']} already there")

    if report.reps_sent != len(work.ledger_lines):  # pragma: no cover - the server counted wrong
        raise WoodshedError("the server's rep count does not add up; run --verify.")
    return report


# verify -----------------------------------------------------------------------------------


@dataclass
class Verification:
    songs: int = 0
    sections: int = 0
    reps: int = 0
    mismatches: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.mismatches


def _close(a: float, b: float) -> bool:
    return math.isclose(a, b, rel_tol=0.0, abs_tol=TOLERANCE)


def verify(repo: Repo, hosted: Hosted) -> Verification:
    """Local `practice.py` / `ledger.py` over the files, against the server's own arithmetic
    over its rows. Read-only on both sides."""
    remote = hosted.call("GET", "/import/summary", "verify")
    lines, _ = read_ledger(repo, skip_corrupt=True)
    reps = list(ledger.read(repo))
    result = Verification(reps=len(reps))
    bad = result.mismatches

    if remote["reps"] != len(lines):
        bad.append(f"rep lines: the file has {len(lines)}, the server holds {remote['reps']}"
                   + (" (practised on the server since migrating? then they differ legitimately)"
                      if remote["reps"] > len(lines) else ""))

    local_songs = repo.list_songs()
    for slug in sorted({r.song for r in reps} - set(local_songs)):
        theirs = remote["songs"].get(slug)
        if theirs is None or not theirs["tombstone"]:
            bad.append(f"{slug}: the ledger names it but the server has no tombstone for it")

    for slug in local_songs:
        song = load_song(repo.song_dir(slug) / "song.yaml")
        theirs = remote["songs"].get(slug)
        if theirs is None:
            bad.append(f"{slug}: not on the server")
            continue
        result.songs += 1
        mine = [r for r in reps if r.song == slug]
        if theirs["tombstone"]:
            bad.append(f"{slug}: the server only has a tombstone (import its song.yaml)")
        if theirs["reps"] != len(mine):
            bad.append(f"{slug}: {len(mine)} rep line(s) in the file, "
                       f"{theirs['reps']} on the server")
        want = practice.song_readiness(song, mine, song.practice).ratio
        if not _close(want, theirs["readiness"]):
            bad.append(f"{slug}: readiness {want!r} locally, {theirs['readiness']!r} on the server")
        for section in song.sections:
            result.sections += 1
            local = ledger.totals(mine, slug, section.id)
            remote_section = theirs["sections"].get(section.id)
            if remote_section is None:
                bad.append(f"{slug}/{section.id}: section missing on the server")
                continue
            if (local.passes, local.cleans) != (remote_section["passes"], remote_section["cleans"]):
                bad.append(f"{slug}/{section.id}: passes/cleans {local.passes}/{local.cleans} "
                           f"locally, {remote_section['passes']}/{remote_section['cleans']} "
                           "on the server")
            if not _close(local.minutes, remote_section["minutes"]):
                bad.append(f"{slug}/{section.id}: minutes {local.minutes!r} locally, "
                           f"{remote_section['minutes']!r} on the server")
        total = ledger.totals(mine, slug)
        t = theirs["totals"]
        if (total.passes, total.cleans) != (t["passes"], t["cleans"]) or not _close(
                total.minutes, t["minutes"]):
            bad.append(f"{slug}: song totals {total} locally, {t} on the server")
    return result
