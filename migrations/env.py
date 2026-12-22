from alembic import context
from psycopg import connect
from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

from agent_studio.core.config import get_settings

database_url = get_settings().database_url
if not database_url:
    raise RuntimeError("Set AGENT_STUDIO_DATABASE_URL before running migrations")

engine = create_engine(
    "postgresql+psycopg://",
    creator=lambda: connect(database_url.get_secret_value(), connect_timeout=5),
    poolclass=NullPool,
)
with engine.connect() as connection:
    connection.exec_driver_sql("CREATE SCHEMA IF NOT EXISTS agent")
    connection.commit()
    context.configure(connection=connection, version_table_schema="agent")
    with context.begin_transaction():
        context.run_migrations()
