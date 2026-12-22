"""Persist completed and skipped workflow steps."""

from alembic import op

revision = "0002_step_checkpoints"
down_revision = "0001_jobs_and_outbox"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE agent.step_checkpoints (
            job_id text NOT NULL REFERENCES agent.jobs (job_id) ON DELETE CASCADE,
            step_id text NOT NULL,
            definition_digest text NOT NULL,
            output jsonb CHECK (jsonb_typeof(output) = 'object'),
            created_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (job_id, step_id)
        )
    """)


def downgrade() -> None:
    op.execute("DROP TABLE agent.step_checkpoints")
