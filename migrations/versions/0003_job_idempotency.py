"""Persist CMS submission idempotency keys."""

from alembic import op

revision = "0003_job_idempotency"
down_revision = "0002_step_checkpoints"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE agent.jobs ADD COLUMN idempotency_key varchar(128) UNIQUE")


def downgrade() -> None:
    op.execute("ALTER TABLE agent.jobs DROP COLUMN idempotency_key")
