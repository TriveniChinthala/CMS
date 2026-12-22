"""Add the response-queue destination."""

from alembic import op

revision = "0009_completion_outbox"
down_revision = "0008_outbox_ready_at"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE agent.outbox DROP CONSTRAINT outbox_destination_check")
    op.execute("""
        ALTER TABLE agent.outbox ADD CONSTRAINT outbox_destination_check
        CHECK (destination IN ('request', 'dead_letter', 'response'))
    """)


def downgrade() -> None:
    op.execute("DELETE FROM agent.outbox WHERE destination = 'response'")
    op.execute("ALTER TABLE agent.outbox DROP CONSTRAINT outbox_destination_check")
    op.execute("""
        ALTER TABLE agent.outbox ADD CONSTRAINT outbox_destination_check
        CHECK (destination IN ('request', 'dead_letter'))
    """)
