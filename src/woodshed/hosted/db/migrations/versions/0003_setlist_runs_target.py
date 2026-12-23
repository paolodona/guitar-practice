"""0003: `setlists.runs_target`, how many full plays of each song make it gig-ready (2026-12-23).

NULL means the default (`gig.RUNS_TARGET`), so every existing setlist is unchanged.

Revision ID: 0003_setlist_runs_target
Revises: 0002_rep_rewind_to
"""

from alembic import op

revision = "0003_setlist_runs_target"
down_revision = "0002_rep_rewind_to"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE setlists ADD COLUMN runs_target INTEGER")


def downgrade() -> None:
    op.execute("ALTER TABLE setlists DROP COLUMN runs_target")
