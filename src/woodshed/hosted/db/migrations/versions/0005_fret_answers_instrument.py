"""0005: `fret_answers.instrument`, so a bass is learnt separately from a guitar (2026-12-28).

Every answer before this was given on a guitar, which is the column's default. ADD COLUMN with a
default rewrites no row, so the append-only triggers stay in place throughout.

Revision ID: 0005_fret_answers_instrument
Revises: 0004_fret_answers
"""

from alembic import op

revision = "0005_fret_answers_instrument"
down_revision = "0004_fret_answers"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE fret_answers ADD COLUMN instrument TEXT NOT NULL DEFAULT 'guitar'")


def downgrade() -> None:
    raise NotImplementedError("fret_answers is append-only; there is no going back on its schema")
