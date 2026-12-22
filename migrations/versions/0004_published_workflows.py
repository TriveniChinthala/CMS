"""Store published workflow versions and pin jobs to them."""

from alembic import op

revision = "0004_published_workflows"
down_revision = "0003_job_idempotency"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE agent.published_workflows (
            workflow_id varchar(128) NOT NULL,
            version integer NOT NULL CHECK (version > 0),
            definition jsonb NOT NULL,
            PRIMARY KEY (workflow_id, version)
        )
    """)
    op.execute("""
        ALTER TABLE agent.jobs
        ADD COLUMN published_workflow_version integer,
        ADD CONSTRAINT job_published_version_matches
            CHECK (published_workflow_version = workflow_version),
        ADD CONSTRAINT job_published_workflow_exists
            FOREIGN KEY (workflow_id, published_workflow_version)
            REFERENCES agent.published_workflows (workflow_id, version)
    """)


def downgrade() -> None:
    op.execute("ALTER TABLE agent.jobs DROP COLUMN published_workflow_version")
    op.execute("DROP TABLE agent.published_workflows")
