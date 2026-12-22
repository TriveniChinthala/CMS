"""Postgres-backed job store (mutable live job state). Mirrors JobStore."""

from __future__ import annotations

import json
from datetime import datetime, timezone

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from mlr_backend.core.enums import JobStatus, MaterialType
from mlr_backend.core.job_store import JobRecord


def _now() -> str:
    """Return the current UTC time as an ISO-8601 string."""
    return datetime.now(timezone.utc).isoformat()


def _row_to_record(row: dict) -> JobRecord:
    """Convert a DB row dict into a :class:`JobRecord`.

    JSONB columns are already dicts from psycopg — do NOT json.loads them.
    """
    return JobRecord(
        review_id=row["review_id"],
        material_type=row["material_type"],
        document_name=row["document_name"],
        status=row["status"],
        progress_done=row["progress_done"],
        progress_total=row["progress_total"],
        report=row["report"],  # ponytail: JSONB already decoded by psycopg
        error=row["error"],
        created_at=row["created_at"],
        completed_at=row["completed_at"],
    )


class PostgresJobStore:
    """Postgres-backed replacement for :class:`~mlr_backend.core.job_store.JobStore`.

    Accepts a :class:`psycopg_pool.ConnectionPool` so the pool lifetime is
    managed by the caller (typically the FastAPI lifespan handler).
    """

    def __init__(self, pool: ConnectionPool) -> None:
        self._pool = pool

    def init_db(self) -> None:
        """Create the ``review_job`` table if it does not exist."""
        with self._pool.connection() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS review_job (
                    review_id      TEXT PRIMARY KEY,
                    material_type  TEXT NOT NULL,
                    document_name  TEXT NOT NULL,
                    status         TEXT NOT NULL,
                    progress_done  INTEGER NOT NULL DEFAULT 0,
                    progress_total INTEGER NOT NULL DEFAULT 0,
                    report         JSONB,
                    error          TEXT,
                    created_at     TEXT NOT NULL,
                    completed_at   TEXT
                )
                """
            )

    def create_job(
        self, review_id: str, material_type: MaterialType, document_name: str
    ) -> None:
        """Insert a new job in ``QUEUED`` state."""
        with self._pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO review_job (
                    review_id, material_type, document_name, status,
                    progress_done, progress_total, report, error,
                    created_at, completed_at
                ) VALUES (%s, %s, %s, %s, 0, 0, NULL, NULL, %s, NULL)
                """,
                (
                    review_id,
                    material_type.value,
                    document_name,
                    JobStatus.QUEUED.value,
                    _now(),
                ),
            )

    def set_status(
        self, review_id: str, status: JobStatus, *, error: str | None = None
    ) -> None:
        """Update a job's status (and optional error message)."""
        with self._pool.connection() as conn:
            conn.execute(
                "UPDATE review_job SET status = %s, error = %s WHERE review_id = %s",
                (status.value, error, review_id),
            )

    def set_progress(self, review_id: str, done: int, total: int) -> None:
        """Update completed/total check counters for polling."""
        with self._pool.connection() as conn:
            conn.execute(
                "UPDATE review_job SET progress_done = %s, progress_total = %s "
                "WHERE review_id = %s",
                (done, total, review_id),
            )

    def save_report(self, review_id: str, report: dict) -> None:
        """Persist the final report and mark the job COMPLETED."""
        with self._pool.connection() as conn:
            conn.execute(
                "UPDATE review_job SET report = %s, status = %s, completed_at = %s "
                "WHERE review_id = %s",
                (
                    json.dumps(report),
                    JobStatus.COMPLETED.value,
                    _now(),
                    review_id,
                ),
            )

    def get_job(self, review_id: str) -> JobRecord | None:
        """Fetch a single job, or ``None`` if unknown."""
        with self._pool.connection() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM review_job WHERE review_id = %s", (review_id,)
            )
            row = cur.fetchone()
            return _row_to_record(row) if row else None

    def list_jobs(self) -> list[JobRecord]:
        """Return all jobs, newest first."""
        with self._pool.connection() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM review_job ORDER BY created_at DESC")
            return [_row_to_record(r) for r in cur.fetchall()]
