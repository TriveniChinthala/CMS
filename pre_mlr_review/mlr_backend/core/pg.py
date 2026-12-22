"""Shared Postgres connection pool (sync psycopg v3)."""

from __future__ import annotations

from psycopg_pool import ConnectionPool


def make_pool(dsn: str, *, min_size: int = 1, max_size: int = 8) -> ConnectionPool:
    """Open a connection pool for ``dsn``. Caller closes it on shutdown."""
    pool = ConnectionPool(conninfo=dsn, min_size=min_size, max_size=max_size, open=True)
    return pool
