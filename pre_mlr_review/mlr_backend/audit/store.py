"""Append-only audit log with a tamper-evident hash chain.

Only INSERT and SELECT are implemented; there is intentionally no update/delete.
At the DB level the app role is granted only INSERT/SELECT on ``audit_log``
(see db/audit_grants.sql). psycopg is imported lazily so this module and the
in-memory double load without psycopg installed.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any, Protocol

from mlr_backend.audit.hashchain import row_hash, verify_chain

if TYPE_CHECKING:
    from psycopg_pool import ConnectionPool


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class AuditStore(Protocol):
    def init_db(self) -> None: ...
    def record(self, review_id: str, event_type: str, payload: dict[str, Any]) -> None: ...
    def events(self, review_id: str) -> list[dict]: ...
    def verify(self, review_id: str) -> bool: ...


class PostgresAuditStore:
    """Append-only audit log in Postgres. No update/delete by design."""

    def __init__(self, pool: "ConnectionPool") -> None:
        self._pool = pool

    def init_db(self) -> None:
        with self._pool.connection() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS audit_log (
                    id          BIGSERIAL PRIMARY KEY,
                    review_id   TEXT NOT NULL,
                    event_type  TEXT NOT NULL,
                    payload     JSONB NOT NULL,
                    created_at  TEXT NOT NULL,
                    prev_hash   TEXT NOT NULL,
                    row_hash    TEXT NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS audit_log_review_idx ON audit_log (review_id)"
            )

    def record(self, review_id: str, event_type: str, payload: dict[str, Any]) -> None:
        from psycopg.rows import dict_row
        from psycopg.types.json import Jsonb

        created_at = _now()
        with self._pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            prev = cur.execute(
                "SELECT row_hash FROM audit_log ORDER BY id DESC LIMIT 1"
            ).fetchone()
            prev_hash = prev["row_hash"] if prev else ""
            rh = row_hash(
                prev_hash, review_id=review_id, event_type=event_type,
                created_at=created_at, payload=payload,
            )
            conn.execute(
                "INSERT INTO audit_log (review_id, event_type, payload, created_at, prev_hash, row_hash) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
                (review_id, event_type, Jsonb(payload), created_at, prev_hash, rh),
            )

    def events(self, review_id: str) -> list[dict]:
        from psycopg.rows import dict_row

        with self._pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            return cur.execute(
                "SELECT * FROM audit_log WHERE review_id = %s ORDER BY id", (review_id,)
            ).fetchall()

    def verify(self, review_id: str) -> bool:
        return verify_chain(self.events(review_id))


class InMemoryAuditStore:
    """Test/dev double: same contract, no database, no psycopg."""

    def __init__(self) -> None:
        self._rows: list[dict] = []

    def init_db(self) -> None:
        # No-op: the in-memory double has no schema to create.
        return

    def record(self, review_id: str, event_type: str, payload: dict[str, Any]) -> None:
        prev_hash = self._rows[-1]["row_hash"] if self._rows else ""
        created_at = _now()
        rh = row_hash(
            prev_hash, review_id=review_id, event_type=event_type,
            created_at=created_at, payload=payload,
        )
        self._rows.append({
            "review_id": review_id, "event_type": event_type, "payload": payload,
            "created_at": created_at, "prev_hash": prev_hash, "row_hash": rh,
        })

    def events(self, review_id: str) -> list[dict]:
        return [r for r in self._rows if r["review_id"] == review_id]

    def verify(self, review_id: str) -> bool:
        return verify_chain([r for r in self._rows if r["review_id"] == review_id])
