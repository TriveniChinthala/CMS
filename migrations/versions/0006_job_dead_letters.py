"""Route exhausted jobs to a dead-letter queue and track replays."""

from alembic import op

revision = "0006_job_dead_letters"
down_revision = "0005_worker_retry"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE agent.jobs ADD COLUMN retry_attempt_offset integer NOT NULL DEFAULT 0
        CHECK (retry_attempt_offset BETWEEN 0 AND attempts)
    """)
    op.execute("""
        ALTER TABLE agent.outbox
        ADD COLUMN destination text NOT NULL DEFAULT 'request'
            CHECK (destination IN ('request', 'dead_letter')),
        ADD COLUMN replayed_at timestamptz
            CHECK (replayed_at IS NULL OR destination = 'dead_letter')
    """)


def downgrade() -> None:
    op.execute("DELETE FROM agent.outbox WHERE destination = 'dead_letter'")
    op.execute("ALTER TABLE agent.outbox DROP COLUMN replayed_at, DROP COLUMN destination")
    op.execute("ALTER TABLE agent.jobs DROP COLUMN retry_attempt_offset")
