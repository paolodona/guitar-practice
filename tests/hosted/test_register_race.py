"""`media._register` must be safe when two threads index the same cache file at once.

The render worker registers the file it just wrote while a request that finds the file on
disk registers it too: each sees "no row yet" and both insert. The loser used to raise a
UNIQUE-constraint IntegrityError (an intermittent 500 on a render that had in fact worked).
"""

from __future__ import annotations

from sqlmodel import Session, select

from woodshed.hosted import media
from woodshed.hosted.db.models import AudioBlob, CacheEntry


def test_a_second_register_of_the_same_key_is_a_no_op(engine, tmp_path) -> None:
    dest = tmp_path / "cache" / "renders" / "k.flac"
    dest.parent.mkdir(parents=True)
    dest.write_bytes(b"x" * 10)
    with Session(engine) as db:
        db.add(AudioBlob(sha256="sha", bytes=4, ext="wav"))
        db.commit()
    with Session(engine) as a, Session(engine) as b:
        media._register(a, "k", "render", "sha", tmp_path, dest)
        # `b` has not seen the row yet: its FIRST lookup says "absent" (the interleaving of
        # the worker thread and the request thread), later lookups see the truth.
        original_get = b.get
        calls = []

        def stale_first(*args, **kw):
            calls.append(1)
            return None if len(calls) == 1 else original_get(*args, **kw)

        b.get = stale_first  # type: ignore[method-assign]
        try:
            media._register(b, "k", "render", "sha", tmp_path, dest)  # must not raise
        finally:
            b.get = original_get  # type: ignore[method-assign]
    with Session(engine) as db:
        rows = db.exec(select(CacheEntry).where(CacheEntry.key == "k")).all()
        assert len(rows) == 1
