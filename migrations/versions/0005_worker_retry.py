"""Persist when a failed attempt may be claimed again."""

from alembic import op

revision = "0005_worker_retry"
down_revision = "0004_published_workflows"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE agent.jobs ADD COLUMN retry_at timestamptz
        CHECK (retry_at IS NULL OR status = 'queued')
    """)


def downgrade() -> None:
    op.execute("ALTER TABLE agent.jobs DROP COLUMN retry_at")
