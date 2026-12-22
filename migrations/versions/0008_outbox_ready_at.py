"""Preserve the first eligible dispatch time independently of publish leases."""

from alembic import op

revision = "0008_outbox_ready_at"
down_revision = "0007_dispatch_reconciliation"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE agent.outbox ADD COLUMN ready_at timestamptz")
    op.execute("UPDATE agent.outbox SET ready_at = available_at")
    op.execute("""
        ALTER TABLE agent.outbox ALTER COLUMN ready_at SET DEFAULT now(),
                                 ALTER COLUMN ready_at SET NOT NULL
    """)
    op.execute("""
        CREATE INDEX pending_outbox_by_ready_time ON agent.outbox (ready_at)
        WHERE published_at IS NULL
    """)


def downgrade() -> None:
    op.execute("DROP INDEX agent.pending_outbox_by_ready_time")
    op.execute("ALTER TABLE agent.outbox DROP COLUMN ready_at")
