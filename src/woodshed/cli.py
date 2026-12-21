"""``woodshed`` -- the command line for the practice tool.

Run ``woodshed`` with no arguments (or ``--help``) for the command list, or
``woodshed <cmd> -h`` for one command. ``woodshed doctor`` first, if something
is not working.

Every command here is a thin wrapper around a function the server also
calls -- see docs/01-architecture.md's "one action table" rule and
CLAUDE.md's "the repo is the database": nothing here duplicates validation
that ``manifest.py`` or ``sections.py`` already does.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import uuid
import wave
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from woodshed import ledger, practice, sections
from woodshed import loudness as loudness_module
from woodshed.clock import pre_roll_seconds
from woodshed.errors import WoodshedError
from woodshed.ledger import Rep
from woodshed.library import Repo, find_root, slugify
from woodshed.manifest import (
    Loudness,
    Recording,
    Section,
    Song,
    Tempo,
    effective_pre_roll_beats,
    ensure_deletable,
    hash_file,
    load_song,
    save_song,
    whole_song_section,
)
from woodshed.tuning import KNOWN_TUNINGS

#: Fallback for `woodshed serve --port`'s default if `woodshed.server` cannot
#: be imported (see `_serve_default_port`) -- docs/01-architecture.md's own
#: example. `woodshed.server.DEFAULT_PORT` is the real single source of
#: truth whenever the module is importable.
_FALLBACK_PORT = 8477

EPILOGUE = """\
typical order of work for one song:
  woodshed add "path/to/song.wav" --title "Can't Stop" --artist "..."
  woodshed section can-t-stop add "Full solo" 178.4 262.9
  woodshed serve                       # draw the rest, loop, and count reps

before a session away from the machine, warm the cache:
  woodshed render can-t-stop solo --ladder

or check the toolchain first:
  woodshed doctor
"""

#: name -> the phase that will build it (docs/07-roadmap.md), for the honest
#: "not built yet" refusal on a command this unit does not implement. Empty
#: since 2026-09-06: `add`, `analyze`, `section`, `setlist`, `capture`,
#: `render`, `status`, `log`, `serve`, `doctor` and `scan` -- the full list
#: docs/01-architecture.md names -- are all real now. Kept (rather than
#: deleted) because the honest-refusal machinery below is the right shape
#: for the next command that gets named before it is written.
_NOT_YET_IMPLEMENTED: dict[str, str] = {}


def use_utf8() -> None:
    """Make stdout and stderr able to carry the characters the CLI prints.

    Lifted from rambass-live/src/rambass/cli.py:71 (verbatim except the
    docstring's example command). Measured on Paolo's machine before this
    existed: on Windows a console that has not been switched to UTF-8 hands
    Python a ``cp1252`` stdout, so the *first* box-drawing or unicode-flat
    character raises ``UnicodeEncodeError`` and the command produces nothing
    at all -- with an error message that points at a codec rather than a
    codepage. Setting ``PYTHONIOENCODING=utf-8`` fixes it for one person on
    one machine; this fixes it everywhere.

    Everything here is best-effort on purpose: ``sys.stdout`` can be ``None``
    (pythonw, a frozen build) or something without ``reconfigure`` (a pipe
    wrapper, a test double), and none of that may take the CLI down before it
    has printed a word.
    """
    for stream in (sys.stdout, sys.stderr):
        if stream is None or getattr(stream, "encoding", "").lower() in (
                "utf-8", "utf8"):
            continue
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError, AttributeError):
            pass


def _say(message: str = "") -> None:
    print(message)


def _repo() -> Repo:
    return Repo(root=find_root())


# ── commands: library ────────────────────────────────────────────────────
def _guess_title(path: Path) -> str:
    """A readable title from a bare filename, for `add` with no --title."""
    return path.stem.replace("_", " ").replace("-", " ").strip().title()


def _wav_duration_s(path: Path) -> float:
    with wave.open(str(path), "rb") as f:
        rate = f.getframerate()
        return f.getnframes() / rate if rate else 0.0


def _ffprobe_duration_s(path: Path) -> float:
    # Imported lazily: tools.py is fine to import from the CLI tier, but a
    # command that never touches a non-wav file should not pay for it.
    from woodshed.tools import locate_tool

    try:
        location = locate_tool("ffprobe")
    except WoodshedError as exc:
        raise WoodshedError(
            f"can't read the duration of {path.name}: ffprobe is needed for "
            f"anything that isn't a .wav.\n{exc}"
        ) from exc
    result = subprocess.run(
        [location.path, "-v", "error", "-show_entries", "format=duration",
         "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=False,
    )
    text = (result.stdout or "").strip()
    if result.returncode != 0 or not text:
        raise WoodshedError(
            f"ffprobe could not read the duration of {path} "
            f"({(result.stderr or '').strip() or 'no output'})"
        )
    return float(text)


def _read_duration_s(path: Path) -> float:
    if path.suffix.lower() == ".wav":
        return _wav_duration_s(path)
    return _ffprobe_duration_s(path)


def analyze_after_bind(repo: Repo, slug: str, audio_path: Path, *, auto_tempo: bool = True) -> None:
    """Peaks + loudness + best-effort tempo auto-detection for a freshly
    bound song -- called automatically by `bind_song_file` and
    `capture.py`'s `bind_segment_to_song`/`bind_segment_as_new_song` so a
    waveform renders, a level-matched playback gain exists, and a real
    tempo grid exists, all without a separate, manual `woodshed analyze`
    step (found live 2026-09-06: nothing about this needs an optional
    dependency except the tempo GUESS itself).

    Peaks and loudness are ALWAYS written: decoding is ffmpeg (already a
    hard requirement -- `_read_duration_s` already uses it for anything
    that isn't a `.wav`), bucketing is pure numpy (`peaks.py`, Tier 2), and
    loudness measurement is pure numpy too (`woodshed.loudness`, hand-rolled
    K-weighting -- see its own module docstring for why that is
    deliberate). No optional dependency involved in either. Tempo is
    auto-detected via librosa only when *auto_tempo* is true (the caller's
    own signal that nothing more specific was requested -- `bind_song_file`
    passes `bpm is None`, so an explicit `--bpm`/upload-form tempo is never
    silently overridden) AND librosa is actually installed; either being
    false leaves the song's existing tempo alone entirely, same graceful
    degrade `doctor.py`'s own optional checks use elsewhere -- never a hard
    failure just because the optional analysis piece is missing or not
    asked for. Loudness has no such gate: it is never skipped.
    """
    from woodshed import peaks as peaks_module
    from woodshed.analyze import load_mono_audio

    samples, sr = load_mono_audio(audio_path)
    peaks_module.write_peaks(repo, slug, peaks_module.multi_resolution(samples, sr))

    path = repo.song_dir(slug) / "song.yaml"
    integrated_lufs, peak_dbfs = loudness_module.measure(samples, sr)
    song = load_song(path)
    song.loudness = Loudness(
        integrated_lufs=integrated_lufs, peak_dbfs=peak_dbfs, source="measured"
    )
    save_song(song, path)

    if not auto_tempo:
        return
    from woodshed.analyze import detect_tempo, librosa_available
    if not librosa_available():
        return
    try:
        tempo = detect_tempo(audio_path)
    except WoodshedError as exc:
        _say(f"  ({slug}: tempo auto-detect skipped -- {exc})")
        return
    song = load_song(path)
    song.tempo = tempo
    save_song(song, path)


def bind_song_file(
    repo: Repo,
    source: Path,
    *,
    title: str,
    artist: str = "",
    album: str | None = None,
    tuning: str = "E standard",
    slug: str | None = None,
    bpm: float | None = None,
    grid_offset_s: float = 0.0,
    time_signature: str = "4/4",
    dest_filename: str | None = None,
) -> Song:
    """Bind *source* as a new song: hash it, read its duration (ffprobe for
    anything that isn't a `.wav`), write `songs/<slug>/audio/<file>` plus a
    minimal `song.yaml`, then run `analyze_after_bind` automatically.
    Shared by `cmd_add` (CLI) and `POST /api/song/upload` (T1, Phase 1.5 --
    the first thing that can do this from a browser) -- CLAUDE.md's "one
    action table" instinct extended to "one binding function," not a
    second copy that can drift.

    Refuses a slug that already exists, same as `cmd_add` always did.
    *dest_filename* is the name to give the copied file under `audio/` when
    it differs from `source.name` -- the upload endpoint writes the
    incoming bytes to a generated temp file first, so `source.name` there
    is not the browser's own filename. *bpm* left as `None` (its own
    default) means "no explicit tempo was requested" -- `analyze_after_bind`
    reads exactly that to decide whether auto-detection is even allowed to
    run; an explicit `bpm` always wins outright, written as the song's
    tempo and never touched afterward.
    """
    if not source.is_file():
        raise WoodshedError(f"no such file: {source}")

    resolved_slug = slug or slugify(title)
    if not resolved_slug:
        raise WoodshedError(f"{title!r} does not slugify to anything usable; pass a slug")
    if resolved_slug in repo.list_songs():
        raise WoodshedError(
            f"songs/{resolved_slug}/song.yaml already exists. Pass a different slug."
        )

    audio_dir = repo.audio_dir(resolved_slug)
    audio_dir.mkdir(parents=True, exist_ok=True)
    dest = audio_dir / (dest_filename or source.name)
    if dest.resolve() != source.resolve():
        shutil.copy2(source, dest)

    duration_s = _read_duration_s(dest)
    song = Song(
        slug=resolved_slug,
        title=title,
        artist=artist,
        album=album,
        recording=Recording(
            file=f"audio/{dest.name}",
            sha256=hash_file(dest),
            duration_s=duration_s,
            tuning=tuning,
        ),
        tempo=Tempo(
            bpm=bpm if bpm is not None else 120.0, source="manual",
            grid_offset_s=grid_offset_s, time_signature=time_signature,
        ),
        sections=[whole_song_section(duration_s)],
    )
    song_path = repo.song_dir(resolved_slug) / "song.yaml"
    save_song(song, song_path)

    analyze_after_bind(repo, resolved_slug, dest, auto_tempo=(bpm is None))
    return load_song(song_path)  # re-read: analyze_after_bind may have updated tempo


def bind_audio_to_song(repo: Repo, slug: str, source: Path) -> Song:
    """Bind *source* as the audio for a song that already exists.

    The other half of `bind_song_file`: that one creates a song from a file,
    this one gives a file to a song that was imported metadata-first and has
    been sitting in the **needs-audio** state (docs/04-sources.md). Copies
    the file under `songs/<slug>/audio/`, hashes it, reads its real duration
    (the imported one came from Spotify and is close, not exact), and runs
    the usual peaks/tempo pass.

    Everything else about the song -- title, artist, `spotify_id`, any
    sections already drawn on it -- is left exactly as it was. It is the
    same song; only the bytes are new.
    """
    if not source.is_file():
        raise WoodshedError(f"no such file: {source}")
    song_path = repo.song_dir(slug) / "song.yaml"
    if not song_path.is_file():
        raise WoodshedError(f"no such song: {slug!r}")
    song = load_song(song_path)

    audio_dir = repo.audio_dir(slug)
    audio_dir.mkdir(parents=True, exist_ok=True)
    dest = audio_dir / source.name
    if dest.resolve() != source.resolve():
        shutil.copy2(source, dest)

    duration_s = _read_duration_s(dest)
    song.recording.file = f"audio/{dest.name}"
    song.recording.sha256 = hash_file(dest)
    song.recording.duration_s = duration_s
    song.recording.source = f"library scan: {source}"
    if not song.sections:
        song.sections = [whole_song_section(duration_s)]
    save_song(song, song_path)

    # `bpm <= 0` is "no tempo has ever been established", the same condition
    # every grid consumer uses and what `bind_song_file` means by `bpm is
    # None`. NOT `source == "manual"`: that is also the pydantic default, so
    # it could not tell a never-set tempo from one someone typed, and
    # librosa would overwrite a hand-entered bpm on bind (found by review
    # 2026-09-07).
    analyze_after_bind(repo, slug, dest, auto_tempo=(song.tempo.bpm <= 0))
    return load_song(song_path)


def cmd_add(args: argparse.Namespace) -> int:
    repo = _repo()
    source = Path(args.path)
    if not source.is_file():
        raise WoodshedError(f"no such file: {source}")

    title = args.title or _guess_title(source)
    song = bind_song_file(
        repo, source,
        title=title, artist=args.artist, album=args.album, tuning=args.tuning,
        slug=args.slug, bpm=args.bpm, grid_offset_s=args.grid_offset,
        time_signature=args.time_signature,
    )
    path = repo.song_dir(song.slug) / "song.yaml"
    _say(f"added {song.slug!r}: {path}")
    if song.tempo.source == "manual":
        _say(f"  {song.recording.duration_s:.1f}s, {song.recording.tuning}, "
             f"bpm {song.tempo.bpm:g} (placeholder -- pass --bpm/--tap, or "
             f"`woodshed doctor` names the installer for auto-detection)")
    else:
        _say(f"  {song.recording.duration_s:.1f}s, {song.recording.tuning}, "
             f"bpm {song.tempo.bpm:g} (source: {song.tempo.source}, peaks cached)")
    return 0


# ── commands: sections ───────────────────────────────────────────────────
def _load_song(repo: Repo, needle: str) -> tuple[str, Path, Song]:
    slug = repo.find_song(needle)
    path = repo.song_dir(slug) / "song.yaml"
    return slug, path, load_song(path)


def _validate_and_save(song: Song, path: Path, new_sections: list[Section]) -> None:
    # The one call the server's POST /api/section will also make -- never
    # duplicate what sections.validate already checks (CLAUDE.md invariant 2).
    sections.validate(new_sections, song.recording.duration_s)
    song.sections = new_sections
    save_song(song, path)


def cmd_section_add(args: argparse.Namespace) -> int:
    repo = _repo()
    slug, path, song = _load_song(repo, args.slug)
    section_id = args.id or slugify(args.name)
    new_section = Section(
        id=section_id,
        name=args.name,
        start_s=args.start_s,
        end_s=args.end_s,
        snapped=args.snapped,
        target_speed=args.target_speed,
        ladder_step=args.ladder_step,
        reps_to_advance=args.reps_to_advance,
        notes=args.notes,
        patch=args.patch,
        lead_in_beats=args.lead_in_beats,
        full_song=args.full_song,
    )
    _validate_and_save(song, path, [*song.sections, new_section])
    _say(f"{slug}: added section {section_id!r} ({args.start_s:g}s-{args.end_s:g}s)")
    return 0


def cmd_section_update(args: argparse.Namespace) -> int:
    repo = _repo()
    slug, path, song = _load_song(repo, args.slug)
    index = next((i for i, s in enumerate(song.sections) if s.id == args.id), None)
    if index is None:
        raise WoodshedError(f"{slug}: no section {args.id!r}")

    overrides = {
        "name": args.name,
        "start_s": args.start_s,
        "end_s": args.end_s,
        "snapped": args.snapped,
        "target_speed": args.target_speed,
        "ladder_step": args.ladder_step,
        "reps_to_advance": args.reps_to_advance,
        "notes": args.notes,
        "patch": args.patch,
        "lead_in_beats": args.lead_in_beats,
        "full_song": args.full_song,
    }
    merged = song.sections[index].model_dump()
    merged.update({k: v for k, v in overrides.items() if v is not None})
    # Re-validate through the model constructor, not model_copy -- model_copy
    # does not re-run _check_span, and a bad edit (end_s <= start_s) must be
    # refused here exactly as it would be on first creation.
    updated = Section.model_validate(merged)

    new_sections = list(song.sections)
    new_sections[index] = updated
    _validate_and_save(song, path, new_sections)
    _say(f"{slug}: updated section {args.id!r}")
    return 0


def cmd_section_rm(args: argparse.Namespace) -> int:
    repo = _repo()
    slug, path, song = _load_song(repo, args.slug)
    target = next((s for s in song.sections if s.id == args.id), None)
    if target is None:
        raise WoodshedError(f"{slug}: no section {args.id!r}")
    ensure_deletable(target)  # refuses the whole-song entry -- see its own docstring
    song.sections = [s for s in song.sections if s.id != args.id]
    save_song(song, path)
    _say(f"{slug}: removed section {args.id!r}")
    return 0


# ── commands: setlists (Phase 1, F1's CLI surface -- setlist.py itself
#    landed with the server routes, but the command line was left unwired) ──
def cmd_setlist_list(args: argparse.Namespace) -> int:  # noqa: ARG001 -- fixed signature
    from woodshed.setlist import list_setlists

    repo = _repo()
    slugs = repo.list_setlists()
    if not slugs:
        _say('no setlists yet -- `woodshed setlist create "The Gig" --tuning "Eb standard"`')
        return 0
    for slug, setlist in zip(slugs, list_setlists(repo), strict=True):
        _say(f"{slug}: {setlist.name!r} ({setlist.tuning}, {len(setlist.songs)} songs)")
    return 0


def cmd_setlist_create(args: argparse.Namespace) -> int:
    from woodshed.manifest import Setlist
    from woodshed.setlist import create

    slug = args.slug or slugify(args.name)
    if not slug:
        raise WoodshedError(f"{args.name!r} does not slugify to anything usable; pass --slug")
    create(_repo(), slug, Setlist(
        name=args.name, tuning=args.tuning, date=args.date, venue=args.venue or "",
    ))
    _say(f"created setlist {slug!r}: {args.name!r} ({args.tuning})")
    return 0


def cmd_setlist_add_song(args: argparse.Namespace) -> int:
    from woodshed.setlist import add_song, load, save

    repo = _repo()
    setlist = add_song(load(repo, args.setlist), args.song, shift=args.shift)
    save(repo, args.setlist, setlist)
    _say(f"{args.setlist}: added {args.song!r}" +
         (f" (shift {args.shift:+d})" if args.shift is not None else " (shift: derived)"))
    return 0


def cmd_setlist_rm_song(args: argparse.Namespace) -> int:
    from woodshed.setlist import load, remove_song, save

    repo = _repo()
    setlist = remove_song(load(repo, args.setlist), args.song)
    save(repo, args.setlist, setlist)
    _say(f"{args.setlist}: removed {args.song!r}")
    return 0


def cmd_setlist_shift(args: argparse.Namespace) -> int:
    from woodshed.setlist import set_shift

    shift = None if args.shift.lower() == "none" else int(args.shift)
    updated = set_shift(_repo(), args.setlist, args.song, shift)
    entry = next(e for e in updated.songs if e.slug == args.song)
    _say(f"{args.setlist}/{args.song}: shift set to "
         f"{'derived' if entry.shift is None else f'{entry.shift:+d}'}")
    return 0


# ── commands: gx100 (#3, N2 follow-up -- reading real patch names) ───────
def cmd_gx100_ports(args: argparse.Namespace) -> int:  # noqa: ARG001 -- fixed signature
    from woodshed import gx100_sync
    from woodshed.tools import require_module

    mido = require_module("mido", "gx100")
    inputs, outputs = list(mido.get_input_names()), list(mido.get_output_names())
    guessed_in, guessed_out = gx100_sync.guess_gx100_ports(inputs, outputs)
    _say("inputs:")
    for name in inputs or ["(none)"]:
        _say(f"  {'-> ' if name == guessed_in else '   '}{name}")
    _say("outputs:")
    for name in outputs or ["(none)"]:
        _say(f"  {'-> ' if name == guessed_out else '   '}{name}")
    return 0


def cmd_gx100_sync(args: argparse.Namespace) -> int:
    from woodshed import gx100, gx100_sync

    repo = _repo()
    _say(
        f"reading {gx100.MAX_PC + 1} memories (U01-1..U32-4) off the pedal -- this takes a "
        "minute or two and will briefly change the pedal's currently loaded patch, restored "
        "when it's done."
    )
    transport = gx100_sync.open_transport(args.port_in, args.port_out)
    try:
        patches = gx100_sync.sync_patch_names(
            transport,
            on_progress=lambda index, name: _say(f"  {gx100.index_to_memory(index)}  {name}"),
        )
    finally:
        transport.close()

    existing = gx100.load_patch_names(repo.gx100_config_path)
    gx100.save_patch_names(
        repo.gx100_config_path, gx100.PatchNames(channel=existing.channel, patches=patches)
    )
    _say(f"wrote {len(patches)} patch names to {repo.gx100_config_path}")
    return 0


# ── commands: the ledger ─────────────────────────────────────────────────
def cmd_log(args: argparse.Namespace) -> int:
    repo = _repo()
    slug, _path, song = _load_song(repo, args.slug)
    if args.section not in {s.id for s in song.sections}:
        raise WoodshedError(f"{slug}: no section {args.section!r}")

    rep = Rep(
        id=str(uuid.uuid4()),
        t=datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        song=slug,
        section=args.section,
        speed=args.speed,
        semitones=args.semitones,
        passed=not args.no_pass,
        clean=args.clean,
        loop_s=args.loop_s,
        setlist=args.setlist,
        source=args.source,
    )
    ledger.append(repo, rep)
    verb = "clean pass" if rep.clean else ("pass" if rep.passed else "attempt")
    _say(f"{slug}/{args.section}: logged a {verb} at {rep.speed:g}%")
    return 0


# ── commands: render (Phase 2, Group I's CLI surface) ────────────────────
def cmd_render(args: argparse.Namespace) -> int:
    """Render sections into the offline cache, or trim the cache to budget.

    The server already renders on demand, so nothing depends on this -- what
    it buys is doing the waiting BEFORE you sit down: "render the next three
    rungs of this solo" is one command, and then every loop that evening is
    a cache hit. `--ladder` renders every rung from the section's start
    speed to its target.

    `--evict` is the other half: `render.evict` reaps orphans (a dragged
    boundary leaves its old render behind, unreachable by fingerprint) and
    then trims oldest-first to the budget. The server runs it after every
    render; this is how to run it deliberately, e.g. before a trip.
    """
    from woodshed import render as render_module
    from woodshed.config import load_config
    from woodshed.ladder import LadderConfig, rungs, starting_speed

    repo = _repo()

    if args.evict:
        max_gb = args.max_gb if args.max_gb is not None else load_config(repo).render.cache_max_gb
        before = sum(p.stat().st_size for p in _cache_files(repo))
        deleted = render_module.evict(repo, max_gb)
        after = sum(p.stat().st_size for p in _cache_files(repo))
        for path in deleted:
            _say(f"  deleted {path.name}")
        _say(f"freed {(before - after) / 1e6:.1f} MB; "
             f"{after / 1e9:.2f} GB of a {max_gb:g} GB budget still in use")
        return 0

    if not args.song:
        raise WoodshedError("render what? pass a song (or --evict to trim the cache)")

    slug, _path, song = _load_song(repo, args.song)
    if args.section:
        sections_to_render = [s for s in song.sections if s.id == args.section]
        if not sections_to_render:
            raise WoodshedError(
                f"{slug}: no section {args.section!r} "
                f"(have: {', '.join(s.id for s in song.sections) or 'none'})"
            )
    else:
        sections_to_render = list(song.sections)

    reps = list(ledger.read(repo))
    total = 0
    for section in sections_to_render:
        cfg = LadderConfig(
            start_speed=(
                section.start_speed if section.start_speed is not None
                else song.practice.start_speed
            ),
            ladder_step=(
                section.ladder_step if section.ladder_step is not None
                else song.practice.ladder_step
            ),
            reps_to_advance=(
                section.reps_to_advance if section.reps_to_advance is not None
                else song.practice.reps_to_advance
            ),
            target_speed=section.target_speed,
        )
        if args.speed:
            speeds = list(args.speed)
        elif args.ladder:
            speeds = rungs(cfg)
        else:
            # Neither given: render the rung you would actually practise
            # next, which is what the ledger already says (the same number
            # the practice screen mounts at).
            speeds = [starting_speed(
                ledger.clean_by_speed(reps, slug, section.id), cfg
            )]
        for speed_pct in speeds:
            dest = render_module.render_section(
                repo, song, section, speed_pct, args.semitones,
                crossfade_ms=song.practice.loop_crossfade_ms,
                pre_roll_s=pre_roll_seconds(
                    effective_pre_roll_beats(song, section), song.tempo.bpm
                ),
                source=args.source, force=args.force,
            )
            total += 1
            _say(f"  {section.id} @ {speed_pct:g}% -> {dest.name}")
    _say(f"{total} render{'' if total == 1 else 's'} in {repo.cache_dir(slug)}")
    return 0


def _cache_files(repo: Repo) -> list[Path]:
    """Every file under every song's cache/ -- used only to report how much
    `--evict` actually freed."""
    files: list[Path] = []
    for slug in repo.list_songs():
        cache_dir = repo.cache_dir(slug)
        if cache_dir.is_dir():
            files.extend(p for p in cache_dir.rglob("*") if p.is_file())
    return files


# ── commands: sources (Phase 3, Group M) ─────────────────────────────────
def cmd_scan(args: argparse.Namespace) -> int:
    """Scan `config.library_paths` for audio that might be a song's recording.

    Prints candidates and stops. Binding is a second, explicit step
    (`--bind N`) because docs/04-sources.md is emphatic about it: never bind
    automatically on a fuzzy match. The failure it prevents is a whole album
    shifted by one, which is invisible until you practise the wrong song.
    """
    from woodshed.config import load_config
    from woodshed.sources import scan_library

    repo = _repo()
    paths = load_config(repo).library_paths
    if not paths:
        _say("no library_paths configured -- add them to config.yaml:")
        _say("  library_paths:")
        _say("    - D:/Music")
        return 0

    slugs = [repo.find_song(args.song)] if args.song else repo.list_songs()
    for slug in slugs:
        song_path = repo.song_dir(slug) / "song.yaml"
        if not song_path.is_file():
            continue
        song = load_song(song_path)
        if (repo.song_dir(slug) / song.recording.file).is_file():
            if args.song:
                _say(f"{slug}: already bound to {song.recording.file}")
            continue
        candidates = scan_library(paths, title=song.title, artist=song.artist)
        _say(f"{slug} -- {song.title} ({song.artist or 'no artist'})")
        if not candidates:
            _say("  no candidates")
            continue
        for index, candidate in enumerate(candidates, start=1):
            _say(f"  {index}. [{candidate.score:.2f} by {candidate.why}] {candidate.path}")
        if args.bind is not None and args.song:
            if not 1 <= args.bind <= len(candidates):
                raise WoodshedError(
                    f"--bind {args.bind}: there are {len(candidates)} candidates"
                )
            chosen = candidates[args.bind - 1]
            bound = bind_audio_to_song(repo, slug, chosen.path)
            _say(f"  bound {chosen.path} -> {bound.recording.file} "
                 f"({bound.recording.duration_s:.1f}s)")
        elif not args.song:
            _say("  (run `woodshed scan <song> --bind N` to bind one)")
    return 0


def cmd_import(args: argparse.Namespace) -> int:
    """Import a Spotify track/album/playlist as needs-audio songs, or
    connect this machine to Spotify in the first place.

    The connect flow is a paste, not a local callback server: Spotify
    redirects to a URL that never has to resolve, the human copies the whole
    thing back, and the code comes out of the query string. Fewer moving
    parts than a listening socket, and it works the same over SSH.
    """
    from woodshed import sources
    from woodshed.config import load_config

    repo = _repo()
    if args.connect:
        client_id = load_config(repo).spotify.client_id
        if not client_id:
            raise WoodshedError(
                "no spotify.client_id in config.yaml.\n"
                "  register an app at https://developer.spotify.com/dashboard, "
                "add the redirect URI below, and put its Client ID (not a secret -- "
                "there is none with PKCE) in config.yaml:\n"
                "    spotify:\n      client_id: ...\n"
                f"  redirect URI: {args.redirect_uri}"
            )
        verifier, challenge = sources.new_pkce()
        _say("open this in a browser, approve, then paste the URL you land on:")
        _say(sources.authorize_url(client_id, args.redirect_uri, challenge))
        pasted = input("redirected URL: ").strip()
        code = _code_from_redirect(pasted)
        creds = sources.exchange_code(client_id, code, verifier, args.redirect_uri)
        path = sources.save_credentials(creds)
        _say(f"connected; token stored in {path} (never in config.yaml)")
        return 0

    if not args.ref:
        raise WoodshedError("nothing to import -- pass a link, a search, or --connect")

    creds = sources.load_credentials()
    if creds is None:
        raise WoodshedError(
            "not connected to Spotify -- run `woodshed import --connect` first"
        )
    if not creds.is_fresh():
        creds = sources.refresh_credentials(creds)
        sources.save_credentials(creds)

    query = " ".join(args.ref)
    try:
        kind, spotify_id = sources.parse_ref(query)
    except WoodshedError:
        tracks = sources.search_tracks(query, creds, limit=args.limit)
        if not tracks:
            _say(f"nothing found for {query!r}")
            return 0
        if not args.yes:
            for index, track in enumerate(tracks, start=1):
                _say(f"  {index}. {track.title} -- {track.artist} "
                     f"({track.duration_s / 60:.0f}:{track.duration_s % 60:02.0f})")
            _say("re-run with --yes to import the first result, or paste a link instead")
            return 0
        tracks = tracks[:1]
        name = tracks[0].title
    else:
        name, tracks = sources.fetch_ref(kind, spotify_id, creds)

    result = sources.import_tracks(
        repo, tracks, tuning=args.tuning, setlist_slug=args.setlist
    )
    _say(f"{name}: {len(result.created)} imported, "
         f"{len(result.already_present)} already here")
    for slug in result.created:
        _say(f"  {slug}  (needs audio -- `woodshed scan {slug}` or capture it)")
    if args.setlist:
        _say(f"added to setlist {args.setlist!r}")
    return 0


def _code_from_redirect(pasted: str) -> str:
    """The `code` parameter out of a pasted redirect URL (or the bare code)."""
    from urllib.parse import parse_qs, urlsplit

    if "code=" not in pasted:
        if pasted and "://" not in pasted:
            return pasted
        raise WoodshedError(f"no ?code= in {pasted!r} -- paste the whole redirected URL")
    query = parse_qs(urlsplit(pasted).query)
    code = query.get("code", [""])[0]
    if not code:
        raise WoodshedError("the pasted URL has an empty code")
    return code


# ── commands: status (Phase 2, K3) ───────────────────────────────────────
def cmd_status(args: argparse.Namespace) -> int:
    """The dashboard, as text. Three shapes, all pure reads of song.yaml,
    setlist.yaml and the ledger:

      woodshed status                     every song, readiness first
      woodshed status <song>              one song, section by section
      woodshed status --setlist <slug>    one setlist, plus what to play next

    Nothing here is cached and nothing is written (CLAUDE.md invariant 6 and
    "the repo is the database"): each number is recomputed from the ledger
    on the spot, which is what keeps this command and the web dashboard from
    ever disagreeing.
    """
    repo = _repo()
    reps = list(ledger.read(repo))
    if args.setlist:
        return _status_setlist(repo, reps, args.setlist)
    if args.song:
        return _status_song(repo, reps, args.song)
    return _status_all(repo, reps)


def _bar(ratio: float, width: int = 16) -> str:
    """A readiness bar. Text, because this is the CLI -- the same number the
    dashboard draws as a bar, shown as one."""
    filled = int(round(max(0.0, min(1.0, ratio)) * width))
    return "#" * filled + "-" * (width - filled)


def _since(last) -> str:
    if last is None:
        return "never"
    days = (datetime.now(UTC) - last).days
    if days <= 0:
        return "today"
    if days == 1:
        return "yesterday"
    return f"{days}d ago"


def _status_all(repo: Repo, reps: list) -> int:
    slugs = repo.list_songs()
    if not slugs:
        _say("no songs yet -- `woodshed add \"path/to/song.wav\" --title ...` starts one.")
        return 0
    rows = []
    for slug in slugs:
        song_path = repo.song_dir(slug) / "song.yaml"
        if not song_path.is_file():
            continue
        song = load_song(song_path)
        ratio = practice.song_readiness(song, reps, song.practice).ratio
        rows.append((ratio, song, ledger.last_practised(reps, slug)))
    rows.sort(key=lambda row: (row[0], row[1].slug))
    _say(f"  {'song':<28}{'sections':>9}   readiness            last")
    for ratio, song, last in rows:
        count = sum(1 for s in song.sections if not s.full_song)
        _say(f"  {song.title[:28]:<28}{count:>9}   [{_bar(ratio)}] {ratio * 100:>3.0f}%   "
             f"{_since(last)}")
    return 0


def _status_song(repo: Repo, reps: list, needle: str) -> int:
    slug, _path, song = _load_song(repo, needle)
    readiness = practice.song_readiness(song, reps, song.practice)
    _say(f"{song.title} -- {song.artist}    [{_bar(readiness.ratio)}] "
         f"{readiness.ratio * 100:.0f}%")
    _say()
    _say(f"  {'section':<24}{'best':>6}{'target':>8}{'reps':>7}{'clean':>7}   last")
    for section in song.sections:
        reps_to_advance = (
            section.reps_to_advance if section.reps_to_advance is not None
            else song.practice.reps_to_advance
        )
        best = ledger.best_sustained_speed(reps, slug, section.id, reps_to_advance)
        totals = ledger.totals(reps, slug, section.id)
        last = ledger.last_practised(reps, slug, section.id)
        _say(f"  {section.name[:24]:<24}{best:>5.0f}%{section.target_speed:>7.0f}%"
             f"{totals.passes:>7}{totals.cleans:>7}   {_since(last)}")
    return 0


def _status_setlist(repo: Repo, reps: list, slug: str) -> int:
    from woodshed.config import load_config
    from woodshed.setlist import effective_shift
    from woodshed.setlist import load as load_setlist

    setlist = load_setlist(repo, slug)
    header = f"{setlist.name}  ({setlist.tuning})"
    if setlist.date is not None:
        weeks = max(0, (setlist.date - datetime.now(UTC).date()).days // 7)
        header += f"  --  {setlist.date.isoformat()}, {weeks} week{'' if weeks == 1 else 's'} away"
    _say(header)
    _say()
    _say(f"  {'song':<28}{'shift':>6}   readiness")
    for entry in setlist.songs:
        song_path = repo.song_dir(entry.slug) / "song.yaml"
        if not song_path.is_file():
            # A needs-audio entry: named in the setlist, nothing bound yet.
            # Degrade, do not refuse (docs/02-data-model.md:160).
            _say(f"  {entry.slug[:28]:<28}{'':>6}   needs audio")
            continue
        song = load_song(song_path)
        ratio = practice.song_readiness(song, reps, song.practice).ratio
        shift = effective_shift(setlist, entry, song)
        _say(f"  {song.title[:28]:<28}{shift:>+6}   [{_bar(ratio)}] {ratio * 100:>3.0f}%")

    ranked = practice.next_up(repo, setlist, reps, load_config(repo).defaults)
    if ranked:
        top = ranked[0]
        top_song = load_song(repo.song_dir(top.song_slug) / "song.yaml")
        top_section = next(s for s in top_song.sections if s.id == top.section_id)
        _say()
        _say(f"  next up: {top_song.title} -- {top_section.name} "
             f"({top.reached * 100:.0f}% of target; gap {top.gap:.2f}, "
             f"cold {top.cold:.2f}, gig {top.gig:.2f})")
    return 0


# ── commands: analysis ────────────────────────────────────────────────────
def cmd_analyze(args: argparse.Namespace) -> int:
    # analyze.py's own top-level imports need no librosa (require_module is
    # only called inside detect_tempo) -- so beat_grid/load_mono_audio are
    # always safe to import; only the auto-detect branch below reaches for
    # detect_tempo, and only that branch pays for a missing librosa. Same
    # lazy-import reasoning as cmd_serve's `from woodshed.server import
    # make_server`: a command that does not need the optional piece must
    # still run without it installed.
    from woodshed import peaks as peaks_module
    from woodshed.analyze import beat_grid, load_mono_audio
    from woodshed.tempofit import tap_tempo

    repo = _repo()
    slug, path, song = _load_song(repo, args.slug)
    audio_path = repo.song_dir(slug) / song.recording.file
    if not audio_path.is_file():
        raise WoodshedError(f"{slug}: no such audio file: {audio_path}")

    grid_offset = args.grid_offset if args.grid_offset is not None else 0.0
    if args.bpm is not None:
        # A typed number is not a fit -- confidence is null, always. See
        # Tempo.confidence's "null when typed by hand" and docs/07-roadmap.md's
        # "manual override, ... recording which it was".
        tempo = Tempo(bpm=args.bpm, source="manual", grid_offset_s=grid_offset,
                       time_signature=args.time_signature, confidence=None)
    elif args.tap:
        bpm = tap_tempo(args.tap)
        if bpm <= 0:
            raise WoodshedError("--tap needs at least two tap timestamps")
        tempo = Tempo(bpm=round(bpm, 2), source="tapped", grid_offset_s=grid_offset,
                       time_signature=args.time_signature, confidence=None)
    else:
        from woodshed.analyze import detect_tempo  # the one librosa-gated path
        tempo = detect_tempo(audio_path)

    song.tempo = tempo
    save_song(song, path)

    # One decode serves tempo detection, the peaks cache, and loudness --
    # docs/01-architecture.md:111 lists tempo+peaks together for exactly this
    # reason, and loudness measurement (woodshed.loudness, pure numpy) rides
    # along the same decode. Peaks and loudness are recomputed regardless of
    # which tempo path was used above, since neither has anything to do with
    # tempo. A second ffmpeg pass on the auto-detect path is the price of
    # detect_tempo's fixed, audio-in-tempo-out signature (see analyze.py);
    # it is a few seconds once per `woodshed analyze`, not a hot path.
    samples, sr = load_mono_audio(audio_path)
    peaks_module.write_peaks(repo, slug, peaks_module.multi_resolution(samples, sr))
    integrated_lufs, peak_dbfs = loudness_module.measure(samples, sr)
    song.loudness = Loudness(
        integrated_lufs=integrated_lufs, peak_dbfs=peak_dbfs, source="measured"
    )
    save_song(song, path)

    grid = beat_grid(tempo, song.recording.duration_s)
    _say(f"{slug}: bpm {tempo.bpm:g} (source: {tempo.source}, "
         f"confidence {tempo.confidence:.2f})" if tempo.confidence is not None
         else f"{slug}: bpm {tempo.bpm:g} (source: {tempo.source})")
    _say(f"  grid offset {tempo.grid_offset_s:.3f}s, {len(grid)} beats over "
         f"{song.recording.duration_s:.1f}s, peaks cached")
    _say(f"  loudness {integrated_lufs:.1f} LUFS, peak {peak_dbfs:.1f} dBFS")
    return 0


# ── commands: the server ─────────────────────────────────────────────────
def cmd_serve(args: argparse.Namespace) -> int:
    repo = _repo()
    # Lazy import: server.py is a sibling unit's file and this keeps a
    # missing/not-yet-built server.py from breaking every other command --
    # only `serve` itself needs it, exactly the reason cmd_doctor imports
    # doctor lazily below.
    try:
        from woodshed.server import make_server
    except ImportError as exc:
        raise WoodshedError(
            "the server isn't available yet (woodshed.server.make_server) -- "
            f"{exc}"
        ) from exc

    server = make_server(repo, port=args.port)
    address = f"http://127.0.0.1:{server.server_address[1]}/"
    _say(f"woodshed serving at {address}  (ctrl-c stops it, or POST /api/shutdown)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        _say("\ninterrupted")
    finally:
        server.server_close()
    return 0


# ── commands: doctor ──────────────────────────────────────────────────────
def cmd_doctor(args: argparse.Namespace) -> int:
    from woodshed.doctor import report

    text, ok = report(_repo())
    _say(text)
    return 0 if ok else 1


# ── commands: capture (Phase 1, H2) ─────────────────────────────────────
def cmd_capture(args: argparse.Namespace) -> int:
    # capture.py's own top-level import needs no pyaudiowpatch (require_module
    # is only called inside the device functions) -- same lazy-import
    # reasoning as cmd_analyze's librosa-gated branch.
    from woodshed.capture import capture as run_capture
    from woodshed.capture import default_device, list_devices

    if args.list_devices:
        for device in list_devices():
            _say(f"[{device.index}] {device.name}  ({device.sample_rate} Hz, "
                 f"{device.channels}ch)")
        return 0

    if args.queue:
        raise WoodshedError(
            "--queue needs an imported tracklist (title/artist/duration per "
            "track) to bind captured segments against -- that's Phase 3's M1 "
            "(Spotify import), not built yet. Capture one song at a time for "
            'now: `woodshed capture "Song title" --artist ...`.'
        )

    if args.split:
        return _cmd_capture_split(args)

    if not args.title:
        raise WoodshedError('a title is required: `woodshed capture "Song title" --artist ...` '
                             "(or --list-devices to see what's available)")

    repo = _repo()
    title = args.title
    slug = args.slug or slugify(title)
    if not slug:
        raise WoodshedError(f"{title!r} does not slugify to anything usable; pass --slug")
    if slug in repo.list_songs():
        raise WoodshedError(
            f"songs/{slug}/song.yaml already exists. Pass --slug to capture this "
            "as a different song."
        )

    if args.device:
        needle = args.device.lower()
        device = next((d for d in list_devices() if needle in d.name.lower()), None)
        if device is None:
            raise WoodshedError(
                f"no loopback device matching {args.device!r} -- "
                "`woodshed capture --list-devices` lists what's available"
            )
    else:
        device = default_device()

    _say(f"arming {device.name!r} ({device.sample_rate} Hz) -- press play over "
         "there now (one track only); recording stops after "
         f"{args.gap_s:g}s of silence, or ctrl-c")
    out_dir = repo.song_dir(slug) / "audio"
    segments = list(run_capture(
        device, out_dir, floor_db=args.floor_db, gap_s=args.gap_s,
    ))

    if not segments:
        raise WoodshedError("nothing captured -- no sound crossed the noise floor")
    if len(segments) > 1:
        raise WoodshedError(
            f"captured {len(segments)} segments but expected exactly one -- "
            "either more than one track played, or noise crossed the floor "
            "mid-silence. The WAV files are still under "
            f"{out_dir} for inspection; re-run once only the intended track "
            "will play."
        )
    segment = segments[0]
    if segment.overflowed:
        raise WoodshedError(
            "this capture reported an audio callback overflow -- a dropout is "
            "silent, so it is not safe to bind; re-capture it"
        )

    dest = out_dir / "segment-001.wav"
    song = Song(
        slug=slug,
        title=title,
        artist=args.artist,
        album=args.album,
        recording=Recording(
            file=f"audio/{dest.name}",
            sha256=hash_file(dest),
            duration_s=segment.duration_s,
            tuning=args.tuning,
            source="capture",
        ),
        tempo=Tempo(
            bpm=args.bpm if args.bpm is not None else 120.0, source="manual",
            grid_offset_s=args.grid_offset, time_signature=args.time_signature,
        ),
        sections=[whole_song_section(segment.duration_s)],
    )
    path = repo.song_dir(slug) / "song.yaml"
    save_song(song, path)

    analyze_after_bind(repo, slug, dest, auto_tempo=(args.bpm is None))
    song = load_song(path)  # re-read: analyze_after_bind may have updated tempo
    _say(f"captured {segment.duration_s:.1f}s -> {slug!r}: {path}")
    if song.tempo.source == "manual":
        _say(f"  bpm {song.tempo.bpm:g} (placeholder -- pass --bpm, or "
             "`woodshed doctor` names the installer for auto-detection)")
    else:
        _say(f"  bpm {song.tempo.bpm:g} (source: {song.tempo.source}, peaks cached)")
    return 0


# ── commands: capture --split, capture-bind (Phase 1.5, Group U, U4) ─────
#
# CLI parity for the capture-first workflow `screens/capture.js` and
# `server.py`'s `/api/capture/*` routes already give the browser -- "lower
# priority, may be cut without blocking this phase's gate" per the plan,
# built anyway since both read/write the SAME on-disk session state U2
# defines (`capture_session.py`), not a second bookkeeping scheme.
#
# One naming departure from the plan's own text, worth saying rather than
# silently diverging: the plan describes `woodshed capture bind <index>
# "<title>" ...` as a SUBCOMMAND of `capture`. argparse cannot host that
# alongside `capture`'s own existing bare `title` positional (H2's single-
# song flow) without an ambiguity between "the next token is a sub-command
# name" and "the next token is the title" -- so binding is its own
# top-level command, `capture-bind`, instead.
def _cmd_capture_split(args: argparse.Namespace) -> int:
    """`woodshed capture --split`: record until Ctrl-C (or `--gap-s`
    trailing silence), split on silence, and print one line per detected
    segment -- never binding anything itself. Writes the SAME
    `capture_session.py` sidecar `POST /api/capture/start|stop` does
    (`capture_runner.CaptureRunner._run`'s own `capture(raw_path=...)` +
    `start_session` call, mirrored here rather than imported, since this
    runs in the foreground on the CLI's own main thread, not a background
    one)."""
    if args.title:
        raise WoodshedError(
            "--split records a whole capture session and doesn't take a title -- "
            'omit it, or drop --split and use `woodshed capture "Song title" '
            "--artist ...` for a single song"
        )

    from woodshed import capture_session
    from woodshed.capture import capture as run_capture
    from woodshed.capture import default_device, list_devices

    if args.device:
        needle = args.device.lower()
        device = next((d for d in list_devices() if needle in d.name.lower()), None)
        if device is None:
            raise WoodshedError(
                f"no loopback device matching {args.device!r} -- "
                "`woodshed capture --list-devices` lists what's available"
            )
    else:
        device = default_device()

    repo = _repo()
    repo.capture_dir.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    raw_path = repo.capture_dir / f"{timestamp}.wav"

    _say(f"arming {device.name!r} ({device.sample_rate} Hz) -- press play over "
         f"there now; ctrl-c (or {args.gap_s:g}s of trailing silence) stops the capture")
    segments = list(run_capture(
        device, raw_path.parent, floor_db=args.floor_db, gap_s=args.gap_s,
        raw_path=raw_path,
    ))

    if not segments:
        raw_path.unlink(missing_ok=True)
        raise WoodshedError("nothing captured -- no sound crossed the noise floor")

    session = capture_session.start_session(repo, raw_path, segments)
    for entry in session.entries:
        flag = "  OVERFLOW -- not safe to bind, re-capture it" if entry.overflowed else ""
        _say(f"[{entry.index}] {entry.duration_s:.1f}s{flag}")
    _say(
        f'{len(session.entries)} segment(s) captured -- `woodshed capture-bind <index> '
        '"<title>" --artist ... --tuning ...` to bind one'
    )
    return 0


def cmd_capture_bind(args: argparse.Namespace) -> int:
    """`woodshed capture-bind <index> "<title>" --artist ... --tuning ... [--setlist
    <slug>]` -- binds one pending segment from the CURRENT capture session
    (`capture_session.current_session`) as a brand-new song, calling the
    SAME `bind_segment_as_new_song` `POST /api/capture/bind`'s `mode="new"`
    calls (`server.py`'s own docstring for that route names it explicitly)
    -- not a second binding path that could drift from the server's."""
    from woodshed import capture_session
    from woodshed.capture import Segment, bind_segment_as_new_song
    from woodshed.setlist import add_song
    from woodshed.setlist import load as load_setlist
    from woodshed.setlist import save as save_setlist

    repo = _repo()
    session = capture_session.current_session(repo)
    if session is None:
        raise WoodshedError(
            "no capture session pending -- `woodshed capture --split` first"
        )
    entry = next((e for e in session.pending if e.index == args.index), None)
    if entry is None:
        raise WoodshedError(f"no such pending capture segment: {args.index}")

    segment = Segment(
        start_frame=entry.start_frame, end_frame=entry.end_frame,
        sample_rate=entry.sample_rate, overflowed=entry.overflowed,
    )
    slug = bind_segment_as_new_song(
        repo, session.raw_path, segment,
        title=args.title, artist=args.artist, tuning=args.tuning,
    )
    capture_session.resolve(repo, args.index, capture_session.STATUS_BOUND)

    _say(f"bound segment {args.index} ({segment.duration_s:.1f}s) -> {slug!r}")
    if args.setlist:
        setlist = load_setlist(repo, args.setlist)
        setlist = add_song(setlist, slug)
        save_setlist(repo, args.setlist, setlist)
        _say(f"  added to setlist {args.setlist!r}")
    return 0


# ── commands: migration to the hosted app (docs/09 section 8, task 6.2) ───
def _migration_token(args: argparse.Namespace) -> str:
    """The CLI bearer token, in memory only: an environment variable, else a pairing code
    (`--code`, or asked for) traded for one. Nothing is written to disk."""
    from woodshed import migrate

    token = os.environ.get(args.token_env, "").strip()
    if token:
        return token
    code = args.code
    if not code:
        try:
            code = input("Pairing code (Settings -> Devices -> pair a CLI): ")
        except EOFError:
            code = ""
    if not code.strip():
        raise WoodshedError(
            "no way to sign in. Make a CLI pairing code in Settings -> Devices, then either\n"
            "  woodshed migrate-local --server <url> --code ABCD-EFGH\n"
            f'  or in PowerShell:  $env:{args.token_env} = "<token>"; woodshed migrate-local '
            "--server <url>"
        )
    return migrate.pair(args.server, code)


def cmd_migrate_local(args: argparse.Namespace) -> int:
    from woodshed import migrate

    repo = _repo()
    migrate.check_server_url(args.server)  # refuse plain http before asking for any secret
    hosted = migrate.connect(args.server, _migration_token(args))
    if args.verify:
        _say(f"verifying {repo.root} against {hosted.server} ...")
        result = migrate.verify(repo, hosted)
        if not result.ok:
            shown = result.mismatches[:20]
            more = len(result.mismatches) - len(shown)
            raise WoodshedError(
                f"verify FAILED: {len(result.mismatches)} difference(s)\n  "
                + "\n  ".join(shown) + (f"\n  ... and {more} more" if more > 0 else "")
                + "\nNothing was changed. Re-run `woodshed migrate-local` (it is safe to repeat), "
                  "then verify again."
            )
        _say(f"verified: {result.songs} song(s), {result.sections} section(s), "
             f"{result.reps} rep line(s) match the server exactly")
        return 0

    _say(f"migrating {repo.root} to {hosted.server} (the local files are only read)")
    report = migrate.migrate_local(repo, hosted, skip_corrupt=args.skip_corrupt, say=_say)
    _say("")
    _say(f"songs:    {report.songs_created} created, {report.songs_existing} already there, "
         f"{report.audio_uploaded} audio file(s) uploaded")
    _say(f"setlists: {report.setlists}")
    _say(f"reps:     {report.reps_sent} sent, {report.reps_inserted} new, "
         f"{report.reps_duplicate} already there")
    if report.needs_audio:
        _say(f"needs audio (no file on disk): {', '.join(report.needs_audio)}")
    if report.audio_differs:
        _say(f"WARNING audio differs from the song.yaml hash: {', '.join(report.audio_differs)}")
    for slug, names in report.skipped_entries.items():
        _say(f"WARNING setlist {slug}: no song for {', '.join(names)} -- left out")
    if report.tombstones:
        _say(f"tombstoned (ledger names a song the repo does not have): "
             f"{', '.join(report.tombstones)}")
    if report.skipped_lines:
        _say(f"WARNING skipped unreadable ledger line(s): "
             f"{', '.join(str(n) for n in report.skipped_lines)}")
    _say("")
    _say("now check it:  woodshed migrate-local --server " + args.server + " --verify")
    return 0


# ── commands: not yet implemented ────────────────────────────────────────
def _make_stub(name: str, phase: str) -> Callable[[argparse.Namespace], int]:
    def _cmd(args: argparse.Namespace) -> int:  # noqa: ARG001 - fixed signature
        raise WoodshedError(
            f"`woodshed {name}` is not built yet -- {phase}. "
            "See docs/07-roadmap.md for the build order."
        )
    return _cmd


# ── parser ────────────────────────────────────────────────────────────────
def _add_section_common_args(parser: argparse.ArgumentParser, *, required: bool) -> None:
    speed_kw = {"type": float}
    step_kw = {"type": float, "default": None}
    reps_kw = {"type": int, "default": None}
    if required:
        speed_kw["default"] = 100.0
    parser.add_argument("--snapped", choices=["beat", "bar", "free"],
                         default="free" if required else None,
                         help="how the boundary was placed (default: free)")
    parser.add_argument("--target-speed", dest="target_speed",
                         help="the speed (percent) this section is worked toward",
                         **speed_kw)
    parser.add_argument("--ladder-step", dest="ladder_step",
                         help="per-section override of the song's ladder step",
                         **step_kw)
    parser.add_argument("--reps-to-advance", dest="reps_to_advance",
                         help="per-section override of reps needed to advance",
                         **reps_kw)
    parser.add_argument("--notes", default=None)
    parser.add_argument("--patch", default=None,
                         help="a gx100 patch id, if this section names one")
    parser.add_argument("--lead-in-beats", dest="lead_in_beats", type=int, default=None,
                         help="per-section override of the song's pre_roll_beats")
    parser.add_argument("--full-song", dest="full_song",
                         action=argparse.BooleanOptionalAction,
                         default=False if required else None,
                         help="a whole-song entry: reps count, but it is excluded "
                              "from next/prev cycling and from the readiness bar "
                              "(default: false)")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="woodshed",
        description="Slow a recording down, drop it to the band's tuning, "
                     "loop a section, and count the reps.",
        epilog=EPILOGUE,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command", metavar="<command>")

    # -- add --
    p = sub.add_parser("add", help="bind an audio file: hash it, read its "
                                    "duration, write a minimal song.yaml")
    p.add_argument("path", help="path to the audio file")
    p.add_argument("--title", help="song title (default: guessed from the filename)")
    p.add_argument("--artist", default="", help="artist name")
    p.add_argument("--album", default=None)
    p.add_argument("--tuning", choices=KNOWN_TUNINGS, default="E standard",
                    help="what the RECORDING is in -- not what you play it in")
    p.add_argument("--slug", default=None, help="override the derived slug")
    p.add_argument("--bpm", type=float, default=None,
                    help="tempo, if known -- omit to auto-detect (needs librosa) "
                         "or fall back to a 120bpm placeholder")
    p.add_argument("--grid-offset", dest="grid_offset", type=float, default=0.0,
                    help="where bar 1 beat 1 lands in the file, in seconds")
    p.add_argument("--time-signature", dest="time_signature", default="4/4")
    p.set_defaults(func=cmd_add)

    # -- section --
    # `slug` sits on the GROUP parser, not each subcommand -- so the shape on
    # the command line matches docs/01-architecture.md's
    # `woodshed section <slug> add "Full solo" 178.4 262.9` exactly.
    p = sub.add_parser("section", help="create, update or delete a section")
    p.add_argument("slug", help="song reference (slug, or a fuzzy title)")
    section_sub = p.add_subparsers(dest="section_command", metavar="<subcommand>")

    sp = section_sub.add_parser("add", help="add a new section")
    sp.add_argument("name", help="section name, e.g. \"Full solo\"")
    sp.add_argument("start_s", type=float, help="start, in seconds into the recording")
    sp.add_argument("end_s", type=float, help="end, in seconds into the recording")
    sp.add_argument("--id", default=None, help="section id (default: slugified name)")
    _add_section_common_args(sp, required=True)
    sp.set_defaults(func=cmd_section_add)

    sp = section_sub.add_parser("update", help="update fields of an existing section")
    sp.add_argument("id", help="the section id to update")
    sp.add_argument("--name", default=None)
    sp.add_argument("--start-s", dest="start_s", type=float, default=None)
    sp.add_argument("--end-s", dest="end_s", type=float, default=None)
    _add_section_common_args(sp, required=False)
    sp.set_defaults(func=cmd_section_update)

    sp = section_sub.add_parser("rm", help="delete a section")
    sp.add_argument("id", help="the section id to delete")
    sp.set_defaults(func=cmd_section_rm)

    # -- log --
    p = sub.add_parser("log", help="append a rep to practice/reps.jsonl")
    p.add_argument("slug", help="song reference (slug, or a fuzzy title)")
    p.add_argument("section", help="the section id practised")
    p.add_argument("--speed", type=float, required=True, help="percent of original tempo")
    p.add_argument("--semitones", type=int, default=0, help="transpose applied for this rep")
    p.add_argument("--clean", action="store_true", help="mark the pass clean (confirmed)")
    p.add_argument("--no-pass", dest="no_pass", action="store_true",
                    help="the loop was seeked or paused -- log an attempt, not a pass")
    p.add_argument("--loop-s", dest="loop_s", type=float, default=0.0,
                    help="wall-clock length of the pass, in seconds")
    p.add_argument("--setlist", default=None, help="which running order this was practised for")
    p.add_argument("--source", choices=["midi", "keyboard", "ui", "auto"],
                    default="keyboard", help="which input filed this rep (default: keyboard)")
    p.set_defaults(func=cmd_log)

    # -- serve --
    p = sub.add_parser("serve", help="start the local web app")
    # Imported here, not at module scope: cli.py keeps its imports lazy (see
    # cmd_serve), and the default must be the one constant server.py itself
    # binds to, not a second copy of it -- rambass-live/src/rambass/cli.py's
    # `_add_serve_args` makes the identical choice for the same reason.
    try:
        from woodshed.server import DEFAULT_PORT as _default_port
    except ImportError:
        _default_port = _FALLBACK_PORT
    p.add_argument("--port", type=int, default=_default_port,
                    help=f"port to serve on (default {_default_port})")
    p.set_defaults(func=cmd_serve)

    # -- doctor --
    p = sub.add_parser("doctor", help="check ffmpeg / rubberband / librosa / "
                                       "the toolchain are usable")
    p.set_defaults(func=cmd_doctor)

    # -- analyze --
    p = sub.add_parser("analyze", help="detect tempo and grid offset, cache peaks")
    p.add_argument("slug", help="song reference (slug, or a fuzzy title)")
    override = p.add_mutually_exclusive_group()
    override.add_argument("--bpm", type=float, default=None,
                           help="skip detection: a typed bpm (source: manual, "
                                "confidence: null)")
    override.add_argument("--tap", type=float, action="append", default=None,
                           metavar="SECONDS",
                           help="skip detection: a tap timestamp in seconds -- "
                                "repeat for each tap (needs at least two); bpm is "
                                "the median of the last 8 inter-tap intervals "
                                "(source: tapped, confidence: null)")
    p.add_argument("--grid-offset", dest="grid_offset", type=float, default=None,
                   help="where bar 1 beat 1 lands in the file, in seconds "
                        "(only used with --bpm/--tap; ignored for detection)")
    p.add_argument("--time-signature", dest="time_signature", default="4/4",
                   help="only used with --bpm/--tap; detection always assumes 4/4")
    p.set_defaults(func=cmd_analyze)

    # -- setlist --
    p = sub.add_parser("setlist", help="create or edit a setlist")
    setlist_sub = p.add_subparsers(dest="setlist_command", metavar="<subcommand>")

    sp = setlist_sub.add_parser("list", help="list every setlist")
    sp.set_defaults(func=cmd_setlist_list)

    sp = setlist_sub.add_parser("create", help="create a new setlist")
    sp.add_argument("name", help='the setlist\'s name, e.g. "Ramba S.S. -- the set"')
    sp.add_argument("--tuning", choices=KNOWN_TUNINGS, required=True,
                     help="the BAND's tuning -- what makes the transpose")
    sp.add_argument("--slug", default=None,
                     help="override the derived slug (default: slugified name)")
    sp.add_argument("--date", default=None, help="YYYY-MM-DD, optional; drives the countdown")
    sp.add_argument("--venue", default=None)
    sp.set_defaults(func=cmd_setlist_create)

    sp = setlist_sub.add_parser("add-song", help="add a song to a setlist's running order")
    sp.add_argument("setlist", help="the setlist's slug")
    sp.add_argument("song", help="the song's slug")
    sp.add_argument("--shift", type=int, default=None,
                     help="explicit override; omit to derive from the setlist's tuning")
    sp.set_defaults(func=cmd_setlist_add_song)

    sp = setlist_sub.add_parser("rm-song", help="remove a song from a setlist")
    sp.add_argument("setlist", help="the setlist's slug")
    sp.add_argument("song", help="the song's slug")
    sp.set_defaults(func=cmd_setlist_rm_song)

    sp = setlist_sub.add_parser("shift", help="set (or clear) a song's shift override")
    sp.add_argument("setlist", help="the setlist's slug")
    sp.add_argument("song", help="the song's slug")
    sp.add_argument("shift", help="an integer, or 'none' to derive from the setlist's tuning")
    sp.set_defaults(func=cmd_setlist_shift)

    # -- gx100 --
    p = sub.add_parser("gx100", help="talk to the GX-100 pedal directly")
    gx100_sub = p.add_subparsers(dest="gx100_command", metavar="<subcommand>")

    sp = gx100_sub.add_parser("ports", help="list MIDI ports, marking the guessed GX-100 pair")
    sp.set_defaults(func=cmd_gx100_ports)

    sp = gx100_sub.add_parser(
        "sync", help="read every patch name off the pedal into config/gx100.yaml"
    )
    sp.add_argument("--port-in", default=None, help="override the guessed input port name")
    sp.add_argument("--port-out", default=None, help="override the guessed output port name")
    sp.set_defaults(func=cmd_gx100_sync)

    # -- capture --
    p = sub.add_parser("capture", help="arm loopback, split a playlist on the gaps")
    p.add_argument("title", nargs="?", default=None,
                    help="song title for a single-song capture (omit with --list-devices)")
    p.add_argument("--artist", default="")
    p.add_argument("--album", default=None)
    p.add_argument("--tuning", choices=KNOWN_TUNINGS, default="E standard",
                    help="what the RECORDING is in -- not what you play it in")
    p.add_argument("--slug", default=None, help="override the derived slug")
    p.add_argument("--bpm", type=float, default=None,
                    help="tempo, if known -- omit to auto-detect (needs librosa) "
                         "or fall back to a 120bpm placeholder")
    p.add_argument("--grid-offset", dest="grid_offset", type=float, default=0.0)
    p.add_argument("--time-signature", dest="time_signature", default="4/4")
    p.add_argument("--device", default=None, help="substring match on the device name "
                                                    "(default: the system's default render device)")
    p.add_argument("--floor-db", dest="floor_db", type=float, default=-50.0,
                    help="the noise floor, in dBFS (default: -50)")
    p.add_argument("--gap-s", dest="gap_s", type=float, default=1.2,
                    help="silence, in seconds, that ends a segment (default: 1.2)")
    p.add_argument("--list-devices", action="store_true",
                    help="list loopback-capable devices and exit")
    p.add_argument("--queue", default=None, metavar="SETLIST",
                    help="capture a whole setlist's tracklist in one pass "
                         "(needs Phase 3's Spotify import; not yet available)")
    p.add_argument("--split", action="store_true",
                    help="record a whole set, split on silence, and print the "
                         "segments found -- binds nothing; follow with "
                         "`woodshed capture-bind` (Phase 1.5, Group U, U4)")
    p.set_defaults(func=cmd_capture)

    # -- capture-bind: U4's own CLI parity for POST /api/capture/bind's
    #    mode="new" --
    p = sub.add_parser(
        "capture-bind",
        help="bind one pending `capture --split` segment as a new song",
    )
    p.add_argument("index", type=int,
                    help="the segment's index, from `capture --split`'s own output")
    p.add_argument("title", help="song title")
    p.add_argument("--artist", default="")
    p.add_argument("--tuning", choices=KNOWN_TUNINGS, default="E standard",
                    help="what the RECORDING is in -- not what you play it in")
    p.add_argument("--setlist", default=None, metavar="SLUG",
                    help="also add the new song to this setlist")
    p.set_defaults(func=cmd_capture_bind)

    # -- status: the dashboard as text (Phase 2, K3) --
    p = sub.add_parser("status", help="the dashboard, as text")
    p.add_argument("song", nargs="?", default=None,
                    help="a song slug or title -- omit for every song")
    p.add_argument("--setlist", default=None, metavar="SLUG",
                    help="show this setlist's rows, shifts and next-up pick instead")
    p.set_defaults(func=cmd_status)

    # -- render: the offline cache, on purpose rather than on demand --
    p = sub.add_parser("render", help="render sections into the offline cache")
    p.add_argument("song", nargs="?", default=None, help="a song slug or title")
    p.add_argument("section", nargs="?", default=None,
                    help="a section id -- omit for every section of the song")
    p.add_argument("--speed", type=float, nargs="+", default=None, metavar="PCT",
                    help="one or more speeds, e.g. --speed 50 55 60")
    p.add_argument("--ladder", action="store_true",
                    help="every rung from the section's start speed to its target")
    p.add_argument("--semitones", type=int, default=0, help="transpose, -6..+6")
    p.add_argument("--source", choices=("mix", "guitar"), default="mix",
                    help="guitar isolates the stem first (needs the separate extra)")
    p.add_argument("--force", action="store_true", help="re-render even on a cache hit")
    p.add_argument("--evict", action="store_true",
                    help="reap orphans and trim the cache to its budget, then stop")
    p.add_argument("--max-gb", type=float, default=None,
                    help="override config.render.cache_max_gb for this eviction")
    p.set_defaults(func=cmd_render)

    # -- scan / import: where songs come from (Phase 3, Group M) --
    p = sub.add_parser(
        "scan", help="scan config.yaml's library_paths for audio to bind"
    )
    p.add_argument("song", nargs="?", default=None,
                    help="a song slug or title -- omit to scan every unbound song")
    p.add_argument("--bind", type=int, default=None, metavar="N",
                    help="bind candidate N (1-based) to this song -- never automatic")
    p.set_defaults(func=cmd_scan)

    p = sub.add_parser(
        "import", help="import a Spotify track/album/playlist as needs-audio songs",
    )
    p.add_argument("ref", nargs="*", help="a Spotify link/URI, or words to search for")
    p.add_argument("--connect", action="store_true",
                    help="authorise this machine with Spotify (PKCE, one time)")
    p.add_argument("--redirect-uri", default="http://127.0.0.1:8477/callback",
                    help="must match the redirect URI registered on the Spotify app")
    p.add_argument("--setlist", default=None, metavar="SLUG",
                    help="also add every imported song to this setlist, in order")
    p.add_argument("--tuning", choices=KNOWN_TUNINGS, default="E standard",
                    help="what the RECORDINGS are in -- not what you play them in")
    p.add_argument("--limit", type=int, default=10, help="search results to show")
    p.add_argument("--yes", action="store_true",
                    help="with a search (not a link): import the first result")
    p.set_defaults(func=cmd_import)

    # -- migrate-local: the one-off move to the hosted app (docs/09 section 8) --
    p = sub.add_parser(
        "migrate-local",
        help="copy this repo's songs, setlists and ledger to the hosted app (one-off)",
        description="Upload songs/, setlists/ and practice/reps.jsonl to the hosted app. "
                    "Idempotent: run it again and nothing is counted twice. The local files "
                    "are only read, never changed. Run with --verify afterwards.",
        epilog="in PowerShell:\n"
               '  woodshed migrate-local --server https://practice.example.com --code ABCD-EFGH\n'
               '  woodshed migrate-local --server https://practice.example.com --code ABCD-EFGH'
               ' --verify\n'
               'or keep the token out of the command line (in memory only, never saved):\n'
               '  $env:WOODSHED_CLI_TOKEN = "<token>"\n'
               '  woodshed migrate-local --server https://practice.example.com',
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument("--server", required=True, metavar="URL",
                   help="the hosted app's address (https; plain http only for localhost)")
    p.add_argument("--code", default=None, metavar="ABCD-EFGH",
                   help="a CLI pairing code from Settings -> Devices (asked for if omitted "
                        "and no token is set)")
    p.add_argument("--token-env", dest="token_env", default="WOODSHED_CLI_TOKEN",
                   metavar="NAME",
                   help="environment variable holding an already-paired token "
                        "(default: WOODSHED_CLI_TOKEN)")
    p.add_argument("--verify", action="store_true",
                   help="change nothing: compare readiness and per-section counts computed "
                        "here with the server's, and the rep line counts; exit 2 on any "
                        "difference")
    p.add_argument("--skip-corrupt", dest="skip_corrupt", action="store_true",
                   help="go on past ledger lines the tool cannot parse (they are named, and "
                        "stay in the file); without this the command refuses")
    p.set_defaults(func=cmd_migrate_local)

    # -- not yet implemented, registered so `--help` is honest about the
    #    tool's eventual shape (docs/01-architecture.md's full command list).
    #    Empty today; the help text is derived from the phase name rather
    #    than kept in a second table that could disagree with it. --
    for name, phase in _NOT_YET_IMPLEMENTED.items():
        p = sub.add_parser(name, help=f"{phase} (not yet implemented)")
        p.add_argument("rest", nargs=argparse.REMAINDER, help=argparse.SUPPRESS)
        p.set_defaults(func=_make_stub(name, phase))

    _remember_group_parsers(parser)
    return parser


def _remember_group_parsers(parser: argparse.ArgumentParser) -> None:
    """Let a bare command group print *its own* help instead of the root's.

    Lifted from rambass-live/src/rambass/cli.py:2827. `woodshed section
    cant-stop` with no further subcommand used to print the top-level usage,
    which lists every command except `add`/`update`/`rm` -- so it read as
    something that had not been built. Each group parser records itself, and
    `main` prints the help for the deepest one the arguments actually
    reached.
    """
    for action in parser._actions:
        if not isinstance(action, argparse._SubParsersAction):
            continue
        for group in action.choices.values():
            if any(isinstance(inner, argparse._SubParsersAction)
                   for inner in group._actions):
                group.set_defaults(_group_parser=group)
                _remember_group_parsers(group)


def main(argv: list[str] | None = None) -> int:
    # First, before anything can try to print a box-drawing or unicode char.
    use_utf8()
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "func", None):
        getattr(args, "_group_parser", parser).print_help()
        return 1
    try:
        return args.func(args)
    except WoodshedError as exc:
        print(f"woodshed: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\ninterrupted", file=sys.stderr)
        return 130
    except BrokenPipeError:
        # Something downstream closed the pipe -- `woodshed section ... | head`
        # is the usual case. Point stdout at /dev/null so the interpreter's
        # own flush on exit does not raise a second time, and exit quietly.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return 0
    # Anything else is a traceback, which is a bug (CLAUDE.md): a WoodshedError
    # is the only refusal this CLI raises on purpose, and nothing here widens
    # that contract by guessing at other exception types to swallow.


if __name__ == "__main__":
    raise SystemExit(main())
