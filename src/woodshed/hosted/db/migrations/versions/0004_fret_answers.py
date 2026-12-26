"""0004: `fret_answers`, the fretboard trainer's ledger (2026-12-26).

One row per note called and found. Append-only by the same triggers as `reps`, and for the same
reason: it cannot be regenerated, and every number on that screen is replayed from it.

Revision ID: 0004_fret_answers
Revises: 0003_setlist_runs_target
"""

from alembic import op

revision = "0004_fret_answers"
down_revision = "0003_setlist_runs_target"
branch_labels = None
depends_on = None

_STATEMENTS = (
    """
CREATE TABLE fret_answers (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    round_id TEXT NOT NULL,
    t TEXT NOT NULL,
    received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    string INTEGER NOT NULL,
    fret INTEGER NOT NULL,
    seconds REAL NOT NULL,
    missed INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    tuning TEXT
)""",
    "CREATE INDEX fret_answers_by_user ON fret_answers(user_id, t)",
    """
CREATE TRIGGER fret_answers_no_update BEFORE UPDATE ON fret_answers
BEGIN SELECT RAISE(ABORT, 'fret_answers is append-only'); END""",
    """
CREATE TRIGGER fret_answers_no_delete BEFORE DELETE ON fret_answers
WHEN NOT EXISTS (SELECT 1 FROM purge_grants WHERE user_id = OLD.user_id)
BEGIN SELECT RAISE(ABORT, 'fret_answers is append-only'); END""",
)


def upgrade() -> None:
    for statement in _STATEMENTS:
        op.execute(statement)


def downgrade() -> None:
    raise NotImplementedError("fret_answers is append-only; there is no going back on its schema")
