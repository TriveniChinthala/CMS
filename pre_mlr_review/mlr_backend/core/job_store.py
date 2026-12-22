"""SQLite-backed persistence for review jobs.

Holds job state between the async ``POST /reviews`` and later polling ``GET``s.
Kept behind this single class so the backing store can be swapped (MySQL/Redis)
without touching the rest of the system.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Protocol

from mlr_backend.core.enums import JobStatus, MaterialType


def _now() -> str:
    """Return the current UTC time as an ISO-8601 string."""
    return datetime.now(timezone.utc).isoformat()


def _row_to_record(row: sqlite3.Row) -> "JobRecord":
    """Convert a DB row into a :class:`JobRecord`, decoding the report JSON."""
    return JobRecord(
        review_id=row["review_id"],
        material_type=row["material_type"],
        document_name=row["document_name"],
        status=row["status"],
        progress_done=row["progress_done"],
        progress_total=row["progress_total"],
        report=json.loads(row["report"]) if row["report"] is not None else None,
        error=row["error"],
        created_at=row["created_at"],
        completed_at=row["completed_at"],
    )


@dataclass
class JobRecord:
    """One row of the ``review_job`` table."""

    review_id: str
    material_type: str
    document_name: str
    status: str
    progress_done: int
    progress_total: int
    report: dict | None
    error: str | None
    created_at: str
    completed_at: str | None


class JobStore(Protocol):
    """Interface for review-job persistence (SQLite or Postgres impl)."""

    def init_db(self) -> None: ...
    def create_job(
        self, review_id: str, material_type: MaterialType, document_name: str
    ) -> None: ...
    def set_status(
        self, review_id: str, status: JobStatus, error: str | None = None
    ) -> None: ...
    def set_progress(self, review_id: str, done: int, total: int) -> None: ...
    def save_report(self, review_id: str, report: dict) -> None: ...
    def get_job(self, review_id: str) -> "JobRecord | None": ...
    def list_jobs(self) -> list["JobRecord"]: ...


class SqliteJobStore:
    """Thin SQLite wrapper for review-job persistence."""

    def __init__(self, db_path: str) -> None:
        self._db_path = db_path

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def init_db(self) -> None:
        """Create the ``review_job`` table if it does not exist."""
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS review_job (
                    review_id      TEXT PRIMARY KEY,
                    material_type  TEXT NOT NULL,
                    document_name  TEXT NOT NULL,
                    status         TEXT NOT NULL,
                    progress_done  INTEGER NOT NULL DEFAULT 0,
                    progress_total INTEGER NOT NULL DEFAULT 0,
                    report         TEXT,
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
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO review_job (
                    review_id, material_type, document_name, status,
                    progress_done, progress_total, report, error,
                    created_at, completed_at
                ) VALUES (?, ?, ?, ?, 0, 0, NULL, NULL, ?, NULL)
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
        with self._connect() as conn:
            conn.execute(
                "UPDATE review_job SET status = ?, error = ? WHERE review_id = ?",
                (status.value, error, review_id),
            )

    def set_progress(self, review_id: str, done: int, total: int) -> None:
        """Update completed/total check counters for polling."""
        with self._connect() as conn:
            conn.execute(
                "UPDATE review_job SET progress_done = ?, progress_total = ? "
                "WHERE review_id = ?",
                (done, total, review_id),
            )

    def save_report(self, review_id: str, report: dict) -> None:
        """Persist the final report and mark the job COMPLETED."""
        with self._connect() as conn:
            conn.execute(
                "UPDATE review_job SET report = ?, status = ?, completed_at = ? "
                "WHERE review_id = ?",
                (
                    json.dumps(report),
                    JobStatus.COMPLETED.value,
                    _now(),
                    review_id,
                ),
            )

    def get_job(self, review_id: str) -> JobRecord | None:
        """Fetch a single job, or ``None`` if unknown."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM review_job WHERE review_id = ?", (review_id,)
            ).fetchone()
        return _row_to_record(row) if row is not None else None

    def list_jobs(self) -> list[JobRecord]:
        """Return all jobs, newest first."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM review_job ORDER BY created_at DESC, rowid DESC"
            ).fetchall()
        return [_row_to_record(row) for row in rows]
