"""0002: `reps.rewind_to`, the "go back to" mark (2026-12-22).

A row with `rewind_to` set is not a rep: it says "from here on, my earlier clean reps of this
section at this speed and above no longer count toward the ladder" (`ledger.latest_rewind`).
Adding a nullable column leaves every existing row exactly as it was, and the append-only
triggers stay in place: ADD COLUMN is not an UPDATE of any row.

Revision ID: 0002_rep_rewind_to
Revises: 0001_initial
"""

from alembic import op

revision = "0002_rep_rewind_to"
down_revision = "0001_initial"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE reps ADD COLUMN rewind_to REAL")


def downgrade() -> None:
    raise NotImplementedError("the ledger is append-only; there is no going back on its schema")
