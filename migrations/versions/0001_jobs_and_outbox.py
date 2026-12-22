"""Create the Agent Studio job and transactional outbox tables."""

from alembic import op

revision = "0001_jobs_and_outbox"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE agent.jobs (
            job_id text PRIMARY KEY,
            workflow_id text NOT NULL CHECK (workflow_id <> ''),
            workflow_version integer NOT NULL CHECK (workflow_version >= 1),
            inputs jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),
            status text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'running', 'completed', 'failed')),
            attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            lease_expires_at timestamptz,
            result jsonb CHECK (jsonb_typeof(result) = 'object'),
            error text,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            CHECK ((status = 'running') = (lease_expires_at IS NOT NULL)),
            CHECK ((status = 'completed') = (result IS NOT NULL)),
            CHECK ((status = 'failed') = (error IS NOT NULL))
        )
    """)
    op.execute("""
        CREATE INDEX running_job_leases ON agent.jobs (lease_expires_at, job_id)
        WHERE status = 'running'
    """)
    op.execute("""
        CREATE TABLE agent.outbox (
            event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            job_id text NOT NULL REFERENCES agent.jobs (job_id) ON DELETE CASCADE,
            available_at timestamptz NOT NULL DEFAULT now(),
            attempt integer NOT NULL DEFAULT 0,
            published_at timestamptz
        )
    """)
    op.execute("""
        CREATE INDEX pending_outbox ON agent.outbox (available_at, event_id)
        WHERE published_at IS NULL
    """)


def downgrade() -> None:
    op.execute("DROP TABLE agent.outbox")
    op.execute("DROP TABLE agent.jobs")
