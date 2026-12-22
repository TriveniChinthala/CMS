"""Track and deduplicate replacement dispatches for unclaimed jobs."""

from alembic import op

revision = "0007_dispatch_reconciliation"
down_revision = "0006_job_dead_letters"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE agent.outbox ADD COLUMN replaces_event_id bigint UNIQUE")
    op.execute("""
        CREATE INDEX outbox_latest_request ON agent.outbox (job_id, event_id DESC)
        INCLUDE (published_at) WHERE destination = 'request'
    """)
    op.execute("""
        CREATE INDEX queued_jobs_by_age ON agent.jobs (updated_at, job_id) WHERE status = 'queued'
    """)


def downgrade() -> None:
    op.execute("DROP INDEX agent.queued_jobs_by_age")
    op.execute("DROP INDEX agent.outbox_latest_request")
    op.execute("ALTER TABLE agent.outbox DROP COLUMN replaces_event_id")
