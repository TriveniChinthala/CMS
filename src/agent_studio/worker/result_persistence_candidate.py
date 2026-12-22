"""D04 result checksum store, selected by ``isolated_result_hash`` for local activation."""

import re
from uuid import UUID

from psycopg import Connection
from psycopg.types.json import Jsonb

from agent_studio.adapters.shared_postgres_job_store import SharedPostgresJobStore
from agent_studio.application.harvest_batch import HARVEST_RELEASE_PINS
from agent_studio.contracts.result_checksum import (
    RESULT_CHECKSUM_ALGORITHM,
    canonical_result_sha256,
)
from agent_studio.core.exceptions import WorkflowSpecError


class ResultHashStore(SharedPostgresJobStore):
    """Use the existing fenced transaction and outbox for authoritative D04 results."""
    @classmethod
    def _persist_checksummed(cls, conn, tenant, job_id, outcome, data, *, importable):
        digest = canonical_result_sha256(data) if outcome == "COMPLETED" and data is not None else None
        conn.execute(
            """
            INSERT INTO agent.execution_results(
                tenant_id, job_id, outcome, result_payload, import_status,
                result_sha256, result_hash_algorithm
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            """,
            (
                tenant,
                job_id,
                outcome,
                None if data is None else Jsonb(data),
                # Only a checksummed result can enter reviewer-confirmed import; the CMS
                # still enforces eligibility, role, confirmation and duplicate checks.
                "pending" if digest and importable else "not_applicable",
                digest,
                RESULT_CHECKSUM_ALGORITHM if digest else None,
            ),
        )
        cls._event(conn, tenant, job_id, "done")


class IsolatedResultHashStore(ResultHashStore):
    @classmethod
    def _result(cls, conn: Connection, tenant: int, job_id: UUID, outcome: str, data: dict | None):
        if conn.info.host != "127.0.0.1" or not re.fullmatch(
            r"as013a_shared[a-z0-9_]*_tests?|cms_agent_[a-z0-9_]+_test", conn.info.dbname
        ):
            raise WorkflowSpecError("D04 persistence requires an isolated loopback fixture")
        cls._persist_checksummed(conn, tenant, job_id, outcome, data, importable=True)


class RegularValidatedPiResultStore(ResultHashStore):
    def verify_restricted_runtime(self) -> None:
        super().verify_restricted_runtime()
        with self._transaction() as conn:
            row = conn.execute("""SELECT EXISTS (SELECT FROM pg_constraint
                WHERE conrelid='agent.execution_results'::regclass
                AND conname='agent_regular_result_checksum' AND convalidated) AS ready""").fetchone()
            if not row or not row["ready"]:
                raise WorkflowSpecError("The approved regular result checksum migration is required")

    @classmethod
    def _result(cls, conn: Connection, tenant: int, job_id: UUID, outcome: str, data: dict | None):
        job = conn.execute("""SELECT feature_key,trigger_type,pinned->'tools' AS tools FROM agent.execution_jobs
            WHERE id=%s AND tenant_id=%s""", (job_id, tenant)).fetchone()
        if not job:
            raise WorkflowSpecError("The regular result has no live tenant job")
        validation = data.get("pi_validation") if isinstance(data, dict) else None
        importable = (
            job["feature_key"] == "pi_extraction" and job["trigger_type"] != "test"
            and "pi_result_validator@1.0.0" in (job["tools"] or {})
            and isinstance(validation, dict) and validation.get("validated") is True
            and validation.get("review_required") is True
            and data.get("overall_eligibility") in ("eligible", "pending")
        )
        cls._persist_checksummed(conn, tenant, job_id, outcome, data, importable=importable)


class RegularHarvestResultStore(RegularValidatedPiResultStore):
    @classmethod
    def _result(cls, conn: Connection, tenant: int, job_id: UUID, outcome: str, data: dict | None):
        scope = conn.execute("""SELECT feature_key,trigger_type,pinned->'tools' AS tools
            FROM agent.execution_jobs WHERE id=%s AND tenant_id=%s""", (job_id, tenant)).fetchone()
        if not scope or scope["feature_key"] != "harvest_claims":
            return super()._result(conn, tenant, job_id, outcome, data)
        importable = (
            outcome == "COMPLETED" and scope["trigger_type"] == "manual"
            and all(f"{name}@{version}" in (scope["tools"] or {}) for name, version in HARVEST_RELEASE_PINS)
            and isinstance(data, dict) and data.get("overall_eligibility") == "eligible"
            and data.get("status") == "draft_payload_only" and data.get("import_executed") is False
        )
        if importable:
            approvals = conn.execute("""SELECT t.status,s.status AS step_status FROM agent.approval_tasks t
                JOIN agent.execution_steps s ON (s.tenant_id,s.job_id,s.step_id)=(t.tenant_id,t.job_id,t.step_id)
               WHERE t.tenant_id=%s AND t.job_id=%s AND s.tool_name='human_approval' AND s.tool_version='1.0.0'""",
                (tenant, job_id)).fetchall()
            importable = bool(approvals) and all(row["status"] == "APPROVED" and row["step_status"] == "COMPLETED" for row in approvals)
        cls._persist_checksummed(conn, tenant, job_id, outcome, data, importable=importable)
