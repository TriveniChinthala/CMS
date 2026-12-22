"""Existing CMS execution tables, using the isolated D01 resolver prototype."""

import json
import logging
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from uuid import UUID, uuid4

from psycopg import Connection, connect
from psycopg.conninfo import conninfo_to_dict
from psycopg.errors import LockNotAvailable, QueryCanceled
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import ValidationError

from agent_studio.adapters.postgres_errors import _retry_postgres_connection_errors
from agent_studio.contracts.section import SectionExtractionResult
from agent_studio.contracts.shared_worker import SharedEvent, SharedJob
from agent_studio.contracts.workflow import StepOutput
from agent_studio.core.config import WorkerRetryPolicy
from agent_studio.core.exceptions import (
    AgentStudioError,
    RetryableError,
    ToolInputError,
    WorkflowCancelled,
    WorkflowExecutionError,
    WorkflowSpecError,
)
from agent_studio.core.telemetry import log_event
from agent_studio.tools.catalog.human_approval.models import (
    ApprovalTaskRequest,
    HumanApprovalOutput,
)
from agent_studio.tools.catalog.human_approval.tool import HUMAN_APPROVAL

logger = logging.getLogger(__name__)

_CONSUMER = "agent-worker"
_SHA256 = re.compile(r"[0-9a-f]{64}")
_TERMINAL = {"COMPLETING", "COMPLETED", "DONE", "FAILED", "CANCELLED", "REJECTED", "EXPIRED"}
_LIVE = """
    id=%s AND tenant_id=%s AND status='RUNNING' AND lease_token=%s
    AND fencing_token=%s AND lease_expires_at>clock_timestamp()
"""
# Worker-owned execution_logs codes (INT-011). CMS owns every non-WORKER_ code.
_WORKER_LOG_EVENTS = {
    "WORKER_STEP_COMPLETED": ("INFO", "Worker step completed"),
    "WORKER_STEP_SKIPPED": ("INFO", "Worker step skipped by its condition"),
    "WORKER_JOB_COMPLETED": ("INFO", "Worker completed the job"),
    "WORKER_JOB_FAILED": ("ERROR", "Worker failed the job"),
    "WORKER_JOB_CANCELLED": ("WARN", "Worker cancelled the job"),
    "WORKER_RETRY_SCHEDULED": ("WARN", "Worker scheduled a retry"),
    "WORKER_LEASE_RECOVERED": ("WARN", "Worker recovered an expired lease"),
}


@dataclass(frozen=True)
class ClaimDecision:
    acknowledge: bool = False
    job: SharedJob | None = None


class SharedPostgresJobStore:
    def __init__(
        self,
        dsn: str,
        worker_id: str,
        *,
        isolated_test: bool = False,
        isolated_human_approval: bool = False,
        isolated_active_cancellation: bool = False,
        regular_tenant: int | None = None,
        regular_new_jobs_since: datetime | None = None,
        regular_harvest: bool = False,
        regular_completion: bool = False,
    ) -> None:
        connection = conninfo_to_dict(dsn)
        database = connection.get("dbname", "")
        if regular_tenant is not None:
            if (
                isolated_test or isolated_human_approval or isolated_active_cancellation
                or regular_tenant <= 0 or regular_new_jobs_since is None or regular_new_jobs_since.utcoffset() is None
                or not re.fullmatch(r"[a-zA-Z0-9.-]+", connection.get("host", ""))
                or not all(connection.get(key) for key in ("port", "dbname", "user"))
                or connection.get("sslmode") != "verify-full"
                or connection.keys() - {"host", "port", "dbname", "user", "password", "sslmode", "sslrootcert"}
            ):
                raise ValueError("Regular Worker requires one explicit tenant and a verified TLS database connection")
        elif (
            not isolated_test
            or regular_harvest or regular_completion
            or connection.get("host") != "127.0.0.1"
            or not (
                database.startswith("as013a_shared")
                or re.fullmatch(r"cms_agent_[a-z0-9_]+_test", database)
            )
            or not connection.get("port")
            or not connection.get("user")
            or connection.keys() - {"host", "port", "dbname", "user", "password"}
        ):
            raise ValueError(
                "The proposed resolver requires an explicitly isolated loopback database"
            )
        self._dsn = dsn
        self._worker_id = worker_id
        self._regular_tenant = regular_tenant
        self._new_jobs_since = regular_new_jobs_since
        self.isolated_human_approval = isolated_human_approval
        self.isolated_active_cancellation = isolated_active_cancellation
        self.human_approval_enabled = isolated_human_approval or regular_harvest
        self.cancellation_enabled = isolated_active_cancellation or regular_harvest
        self.regular_completion = regular_completion

    @contextmanager
    def _connection(self) -> Iterator[Connection]:
        with _retry_postgres_connection_errors("Temporary shared Worker database failure"):
            with connect(
                self._dsn,
                **({"hostaddr": "127.0.0.1"} if self._regular_tenant is None else {"options": "-c search_path=pg_catalog"}),
                connect_timeout=5,
                row_factory=dict_row,
                autocommit=True,
            ) as conn:
                yield conn

    @contextmanager
    def _transaction(
        self, tenant: int | None = None, *, connection: Connection | None = None
    ) -> Iterator[Connection]:
        try:
            resource = self._connection() if connection is None else nullcontext(connection)
            with resource as conn, conn.transaction():
                conn.execute("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='5s'")
                if tenant is not None:
                    self._scope(conn, tenant)
                yield conn
        except (LockNotAvailable, QueryCanceled) as exc:
            raise RetryableError("Shared Worker database operation timed out") from exc

    def verify_restricted_runtime(self) -> None:
        with self._transaction() as conn:
            if self._regular_tenant is not None:
                installed = conn.execute("SELECT to_regprocedure('agent.regular_worker_tenant()') AS binding").fetchone()
                if not installed or not installed["binding"]:
                    raise AgentStudioError("DBA provisioning of the regular Worker identity is required")
                identity = conn.execute(
                    """
                    SELECT agent.regular_worker_tenant() AS tenant,
                           NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
                           AND pg_has_role(r.oid, 'agent_regular_worker_role', 'USAGE')
                           AND NOT EXISTS (SELECT 1 FROM pg_roles legacy WHERE legacy.rolname='agent_worker_role'
                                           AND pg_has_role(r.oid, legacy.oid, 'MEMBER'))
                           AND NOT has_schema_privilege(current_user, 'agent', 'CREATE')
                           AND NOT EXISTS (
                               SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                               WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
                                 AND (has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
                                      OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE,TRIGGER')))
                           AND NOT has_any_column_privilege(current_user, 'agent.model_aliases', 'SELECT')
                           AND NOT has_any_column_privilege(current_user, 'agent.prompts', 'SELECT')
                           AND NOT has_any_column_privilege(current_user, 'agent.regular_worker_identities', 'SELECT')
                           AND NOT EXISTS (
                               SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid AND
                                 m.roleid<>'agent_regular_worker_role'::regrole)
                           AND 8 = (
                               SELECT count(*) FROM pg_policies p
                               JOIN pg_namespace n ON n.nspname=p.schemaname
                               JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=p.tablename
                               WHERE p.schemaname='agent' AND p.policyname='agent_regular_worker_tenant'
                                 AND p.permissive='RESTRICTIVE' AND 'agent_regular_worker_role'=ANY(p.roles)
                                 AND c.relrowsecurity AND c.relforcerowsecurity
                                 AND p.tablename IN ('agents','agent_versions','execution_jobs','execution_steps',
                                     'execution_results','execution_logs','outbox_events','processed_events'))
                           AS restricted
                    FROM pg_roles r WHERE rolname=current_user AND current_user=session_user
                    """
                ).fetchone()
                if not identity or identity["tenant"] != self._regular_tenant or not identity["restricted"]:
                    raise AgentStudioError("Regular Worker must use its approved tenant-bound database login")
                if self.human_approval_enabled:
                    approval = conn.execute("""
                        SELECT has_table_privilege(current_user,'agent.approval_tasks','SELECT')
                          AND has_column_privilege(current_user,'agent.approval_tasks','request_payload','INSERT')
                          AND NOT has_any_column_privilege(current_user,'agent.approval_tasks','UPDATE')
                          AND NOT has_any_column_privilege(current_user,'agent.approval_tasks','REFERENCES')
                          AND NOT has_column_privilege(current_user,'agent.approval_tasks','status','INSERT')
                          AND NOT has_column_privilege(current_user,'agent.approval_tasks','decision_payload','INSERT')
                          AND NOT has_table_privilege(current_user,'agent.approval_tasks','DELETE,TRUNCATE')
                          AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='agent' AND tablename='approval_tasks'
                            AND policyname='agent_regular_worker_tenant' AND permissive='RESTRICTIVE'
                            AND 'agent_regular_worker_role'=ANY(roles))
                          AND (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='agent.approval_tasks'::regclass)
                        AS scoped
                        """).fetchone()
                    if not approval or not approval["scoped"]:
                        raise AgentStudioError("Regular Harvest requires the scoped Worker approval grants")
                if self.regular_completion:
                    provider = conn.execute("""SELECT has_function_privilege(current_user,
                        to_regprocedure('agent.regular_worker_provider_rows(uuid,uuid,bigint,text)'), 'EXECUTE') AS ready""").fetchone()
                    if not provider or not provider["ready"]:
                        raise AgentStudioError("Regular completion requires the live-claim provider resolver grant")
                return
            allowed = conn.execute(
                """
                SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)
                    AND pg_has_role(current_user, 'agent_worker_role', 'USAGE')
                    AND NOT has_table_privilege(current_user, 'public.tenants', 'SELECT')
                    AND NOT has_table_privilege(current_user, 'public.claims', 'SELECT')
                    AND has_function_privilege(current_user, to_regprocedure(
                        'agent.resolve_worker_request_proposed(uuid,uuid,text)'), 'EXECUTE')
                    AND has_function_privilege(current_user, to_regprocedure(
                        'agent.worker_scan_tenants_proposed(text,integer,integer)'), 'EXECUTE')
                    AS allowed
                FROM pg_roles WHERE rolname=current_user AND current_user=session_user
                """
            ).fetchone()
            if not allowed or not allowed["allowed"]:
                raise AgentStudioError("Shared transport requires the restricted D01 test login")

    def verify_tool_pins(self, pins: dict[str, str]) -> None:
        with self._transaction(self._regular_tenant) as conn:
            rows = conn.execute(
                "SELECT name || '@' || version AS pin, metadata_sha256 FROM agent.tool_registry WHERE is_active"
            ).fetchall()
        current = {row["pin"]: row["metadata_sha256"] for row in rows}
        if not pins or any(current.get(pin) != digest for pin, digest in pins.items()):
            raise AgentStudioError("Regular Worker tool fingerprints differ from the active CMS registry")

    @staticmethod
    def _scope(conn: Connection, tenant: int) -> None:
        conn.execute("SELECT set_config('app.current_tenant_id', %s, true)", (str(tenant),))

    @staticmethod
    def _identity(job: SharedJob) -> tuple:
        return UUID(job.job_id), job.tenant_id, job.lease_token, job.fencing_token

    @staticmethod
    def _marker(conn: Connection, event: SharedEvent, tenant: int) -> bool:
        return (
            conn.execute(
                """
            INSERT INTO agent.processed_events(event_id, consumer, tenant_id, job_id, event_type)
            VALUES(%s,%s,%s,%s,%s) ON CONFLICT(event_id, consumer) DO NOTHING
            """,
                (str(event.event_id), _CONSUMER, tenant, event.job_id, event.type),
            ).rowcount
            == 1
        )

    def claim_event(self, event: SharedEvent, lease_seconds: int) -> ClaimDecision:
        if event.type == "done" or lease_seconds <= 0:
            return ClaimDecision()
        envelope = event.model_dump(mode="json")
        with self._transaction(self._regular_tenant) as conn:
            if self._regular_tenant is None:
                tenant = conn.execute(
                    "SELECT agent.resolve_worker_request_proposed(%s,%s,%s) AS tenant",
                    (event.event_id, event.job_id, event.type),
                ).fetchone()["tenant"]
            else:
                tenant = self._regular_tenant
                eligible = conn.execute(
                    """SELECT 1 FROM agent.outbox_events e JOIN agent.execution_jobs j
                       ON (j.id,j.tenant_id)=(e.job_id,e.tenant_id)
                       WHERE e.tenant_id=%s AND e.id=%s AND e.job_id=%s
                         AND e.queue='agent-requests' AND e.event_type=%s AND j.created_at>=%s""",
                    (tenant, event.event_id, event.job_id, event.type, self._new_jobs_since),
                ).fetchone()
                if not eligible:
                    return ClaimDecision()
            if tenant is None:
                return ClaimDecision()
            self._scope(conn, tenant)
            row = conn.execute(
                """
                SELECT j.*, a.slug, v.version FROM agent.execution_jobs j
                JOIN agent.agents a ON (a.id,a.tenant_id)=(j.agent_id,j.tenant_id)
                JOIN agent.agent_versions v
                    ON (v.id,v.agent_id,v.tenant_id)=(j.agent_version_id,j.agent_id,j.tenant_id)
                WHERE j.id=%s AND j.tenant_id=%s FOR UPDATE OF j
                """,
                (event.job_id, tenant),
            ).fetchone()
            if (
                row is None
                or conn.execute(
                    """
                SELECT id FROM agent.outbox_events WHERE id=%s AND job_id=%s AND tenant_id=%s
                  AND queue='agent-requests' AND event_type=%s AND payload=%s
                """,
                    (event.event_id, event.job_id, tenant, event.type, Jsonb(envelope)),
                ).fetchone()
                is None
            ):
                return ClaimDecision()
            if conn.execute(
                """
                SELECT 1 FROM agent.processed_events
                WHERE event_id=%s AND consumer=%s AND tenant_id=%s AND job_id=%s AND event_type=%s
                """,
                (str(event.event_id), _CONSUMER, tenant, event.job_id, event.type),
            ).fetchone():
                return ClaimDecision(acknowledge=True)
            if row["status"] in _TERMINAL:
                return ClaimDecision(acknowledge=self._marker(conn, event, tenant))

            states = ["PENDING", "QUEUED"] if event.type == "start" else ["RESUMING"]
            if row["status"] not in states or row["lease_token"] is not None:
                return ClaimDecision()
            pins = row["pinned"]
            tools = pins.get("tools") if isinstance(pins, dict) else None
            has_approval = isinstance(tools, dict) and "@".join(HUMAN_APPROVAL) in tools
            if has_approval and not self.human_approval_enabled:
                return ClaimDecision()
            if self._regular_tenant is not None and (has_approval or event.type == "resume"):
                if not has_approval or not self.human_approval_enabled or row["feature_key"] != "harvest_claims":
                    return ClaimDecision()
            if (has_approval or event.type == "resume") and not self._approval_claim_allowed(
                conn, event, tenant, row, has_approval
            ):
                return ClaimDecision()
            if self._cancellation_requested(conn, tenant, event.job_id):
                # The authenticated delivery can settle an idle job without starting a tool.
                if self._marker(conn, event, tenant) and self._cancel_unleased(
                    conn, tenant, event.job_id
                ):
                    return ClaimDecision(acknowledge=True)
                raise WorkflowExecutionError("Cancellation claim could not be committed")
            due = conn.execute(
                """
                SELECT 1 FROM agent.execution_jobs WHERE id=%s AND tenant_id=%s
                AND attempt<max_attempts
                AND (next_retry_at IS NULL OR next_retry_at<=clock_timestamp())
                """,
                (event.job_id, tenant),
            ).fetchone()
            if due is None or not self._marker(conn, event, tenant):
                return ClaimDecision()
            updated = conn.execute(
                """
                UPDATE agent.execution_jobs SET status='RUNNING', worker_id=%s, lease_token=%s,
                    fencing_token=fencing_token+1, attempt=attempt+1, next_retry_at=NULL,
                    heartbeat_at=clock_timestamp(),
                    lease_expires_at=clock_timestamp()+%s*interval '1 second',
                    started_at=COALESCE(started_at,clock_timestamp()), updated_at=clock_timestamp()
                WHERE id=%s AND tenant_id=%s RETURNING lease_token, fencing_token, attempt
                """,
                (self._worker_id, uuid4(), lease_seconds, event.job_id, tenant),
            ).fetchone()
            manifest = row["input_manifest"]
            inputs = manifest.get("inputs") if isinstance(manifest, dict) else None
            return ClaimDecision(
                acknowledge=True,
                job=SharedJob(
                    job_id=str(event.job_id),
                    workflow_id=row["slug"],
                    workflow_version=row["version"],
                    inputs=inputs if isinstance(inputs, dict) else {},
                    status="running",
                    attempts=updated["attempt"],
                    result=None,
                    error=None,
                    tenant_id=tenant,
                    agent_id=row["agent_id"],
                    agent_version_id=row["agent_version_id"],
                    document_id=row["document_id"],
                    document_version_id=row["document_version_id"],
                    lease_token=updated["lease_token"],
                    fencing_token=updated["fencing_token"],
                    max_attempts=row["max_attempts"],
                    input_manifest=manifest,
                    pinned=row["pinned"],
                    inputs_ref=row["inputs_ref"],
                ),
            )

    def _approval_claim_allowed(
        self,
        conn: Connection,
        event: SharedEvent,
        tenant: int,
        job: dict,
        has_approval: bool,
    ) -> bool:
        # A full join makes a missing task or missing waiting checkpoint fail closed.
        waiting = conn.execute(
            """
            SELECT COALESCE(s.step_id,t.step_id) AS step_id,
                s.status,s.step_index,s.tool_name,s.tool_version,s.input_payload,s.output_payload,
                s.output_artifact_key,s.attempt,s.fencing_token
            FROM agent.execution_steps s FULL JOIN agent.approval_tasks t
              ON (s.tenant_id,s.job_id,s.step_id)=(t.tenant_id,t.job_id,t.step_id)
            WHERE COALESCE(s.tenant_id,t.tenant_id)=%s AND COALESCE(s.job_id,t.job_id)=%s
              AND (s.status='WAITING_APPROVAL'
                   OR (t.id IS NOT NULL AND s.status IS DISTINCT FROM 'COMPLETED'))
            LIMIT 2
            """,
            (tenant, event.job_id),
        ).fetchall()
        if not waiting:
            if event.type != "start":
                return not has_approval
            # A recovery start cannot recreate an approval whose consumed resume lost both rows.
            return (
                conn.execute(
                    """
                    SELECT 1 FROM agent.processed_events p
                    WHERE p.tenant_id=%s AND p.job_id=%s AND p.consumer=%s AND p.event_type='resume'
                      AND NOT EXISTS (
                        SELECT 1 FROM agent.approval_tasks t JOIN agent.execution_steps s
                          ON (s.tenant_id,s.job_id,s.step_id)=(t.tenant_id,t.job_id,t.step_id)
                        WHERE (t.tenant_id,t.job_id)=(p.tenant_id,p.job_id)
                          AND t.decision_payload->>'resume_event_id'=p.event_id
                          AND s.status='COMPLETED' AND s.tool_name=%s AND s.tool_version=%s
                      )
                    LIMIT 1
                    """,
                    (tenant, event.job_id, _CONSUMER, *HUMAN_APPROVAL),
                ).fetchone()
                is None
            )
        if not self.human_approval_enabled or not has_approval or len(waiting) != 1:
            return False
        (entry,) = waiting
        binding = entry["input_payload"]
        pins = job["pinned"]
        tool_pin = pins["tools"]["@".join(HUMAN_APPROVAL)]
        if not isinstance(tool_pin, dict):
            return False
        expected = {
            "version": 1,
            "spec_sha256": pins.get("spec_sha256"),
            "input_manifest_sha256": pins.get("input_manifest_sha256"),
            "tool_metadata_sha256": tool_pin.get("metadata_sha256"),
        }
        marker = binding.get("_agent_worker_checkpoint") if isinstance(binding, dict) else None
        if isinstance(marker, dict) and any(
            isinstance(pins.get(key), dict) and pins[key] for key in ("models", "prompts")
        ):
            # Provider-pinned jobs also record the model and prompt binding fingerprint.
            # It is recomputed from the pinned rows and compared exactly when the resumed
            # job loads its checkpoints, before any further step runs; here it must be
            # present and well formed, and every other field must match.
            fingerprint = marker.get("provider_binding_sha256")
            marker = (
                {key: value for key, value in marker.items() if key != "provider_binding_sha256"}
                if isinstance(fingerprint, str) and _SHA256.fullmatch(fingerprint)
                else None
            )
        if (
            entry["status"] != "WAITING_APPROVAL"
            or (entry["tool_name"], entry["tool_version"]) != HUMAN_APPROVAL
            or entry["output_payload"] is not None
            or entry["output_artifact_key"] is not None
            or not 0 < entry["attempt"] <= job["attempt"]
            or not 0 < entry["fencing_token"] <= job["fencing_token"]
            or not isinstance(binding, dict)
            or marker != expected
        ):
            return False
        return (
            self._approved_output(
                conn,
                tenant,
                event.job_id,
                entry["step_id"],
                binding,
                resume_event_id=event.event_id if event.type == "resume" else None,
            )
            is not None
        )

    @staticmethod
    def _approved_output(
        conn: Connection,
        tenant: int,
        job_id: UUID,
        step_id: str,
        binding: dict,
        *,
        resume_event_id: UUID | None = None,
    ) -> HumanApprovalOutput | None:
        marker = binding.get("_agent_approval")
        if not isinstance(marker, dict):
            return None
        task = conn.execute(
            """
            SELECT id,request_payload,status,eligible_roles,eligible_user_ids,
                expires_at,created_at,decided_at,decided_by,decision_comment,decision_payload,
                encode(sha256(convert_to(request_payload::text,'UTF8')),'hex') AS request_sha256
            FROM agent.approval_tasks WHERE tenant_id=%s AND job_id=%s AND step_id=%s
            """,
            (tenant, job_id, step_id),
        ).fetchone()
        if (
            task is None
            or task["status"] != "APPROVED"
            or marker != {"task_id": str(task["id"]), "request_sha256": task["request_sha256"]}
            or task["decided_by"] is None
            or task["decided_at"] is None
            or task["expires_at"] is None
            or not task["created_at"] <= task["decided_at"] < task["expires_at"]
        ):
            return None
        payload = task["decision_payload"]
        if not isinstance(payload, dict) or (
            payload.get("decision") != "approved"
            or type(payload.get("decided_by")) is not int
            or payload["decided_by"] != task["decided_by"]
        ):
            return None
        try:
            event_id = UUID(payload["resume_event_id"])
            if str(event_id) != payload["resume_event_id"]:
                return None
            request = ApprovalTaskRequest.model_validate(task["request_payload"])
        except (KeyError, TypeError, ValueError, AttributeError, ValidationError):
            return None
        if (
            (request.job_id, request.tenant_id, request.step_id) != (str(job_id), tenant, step_id)
            or request.eligible_roles != task["eligible_roles"]
            or request.eligible_user_ids != task["eligible_user_ids"]
            or not (request.eligible_roles or request.eligible_user_ids)
            or (request.eligible_user_ids and task["decided_by"] not in request.eligible_user_ids)
            or request.expires_at != task["expires_at"]
        ):
            return None
        if resume_event_id is not None:
            if resume_event_id != event_id:
                return None
        elif (
            conn.execute(
                """
            SELECT 1 FROM agent.processed_events p JOIN agent.outbox_events o
                ON p.event_id=o.id::text AND (p.tenant_id,p.job_id)=(o.tenant_id,o.job_id)
            WHERE p.event_id=%s AND p.consumer=%s AND p.tenant_id=%s AND p.job_id=%s
              AND p.event_type='resume' AND o.event_type='resume' AND o.queue='agent-requests'
              AND o.payload=%s
            """,
                (
                    str(event_id),
                    _CONSUMER,
                    tenant,
                    job_id,
                    Jsonb(
                        SharedEvent(event_id=event_id, job_id=job_id, type="resume").model_dump(
                            mode="json"
                        )
                    ),
                ),
            ).fetchone()
            is None
        ):
            return None
        return HumanApprovalOutput(
            status="decided",
            outcome="approved",
            approved=True,
            next_job_status="RESUME_ALLOWED",
            decided_by=task["decided_by"],
            decided_at=task["decided_at"],
            comment=task["decision_comment"],
            approval_task_request=request,
        )

    def _lock(self, conn: Connection, job: SharedJob) -> bool:
        row = conn.execute(
            """
            SELECT agent_id,agent_version_id,document_id,document_version_id,
                input_manifest,inputs_ref,pinned
            FROM agent.execution_jobs WHERE """
            + _LIVE
            + " FOR UPDATE",
            self._identity(job),
        ).fetchone()
        return row is not None and (
            row["agent_id"],
            row["agent_version_id"],
            row["document_id"],
            row["document_version_id"],
            row["input_manifest"],
            row["inputs_ref"],
            row["pinned"],
        ) == (
            job.agent_id,
            job.agent_version_id,
            job.document_id,
            job.document_version_id,
            job.input_manifest,
            job.inputs_ref,
            job.pinned,
        )

    def write_pi_sections(
        self, job: SharedJob, step_id: str, extraction: SectionExtractionResult
    ) -> tuple[UUID, int]:
        data = extraction.model_dump(
            mode="json", include={"document_id", "taxonomy_id", "taxonomy_version", "sections"}
        )
        sections = data["sections"]
        digest = sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                raise RetryableError("Job lease was lost before saving PI sections")
            self._check_cancellation_locked(conn, job)
            artifact = conn.execute(
                """
                WITH artifact AS (
                    INSERT INTO agent.workflow_artifacts AS recorded (
                        artifact_id, tenant_id, job_id, step_id, destination,
                        document_id, taxonomy_id, taxonomy_version, payload_digest, section_count
                    )
                    VALUES (%s, %s, %s, %s, 'pi_sections', %s, %s, %s, %s, %s)
                    ON CONFLICT (tenant_id, job_id, step_id, destination) DO UPDATE
                    SET payload_digest = recorded.payload_digest
                    WHERE recorded.payload_digest = EXCLUDED.payload_digest
                    RETURNING artifact_id, tenant_id, section_count
                ), saved_sections AS (
                    INSERT INTO agent.workflow_pi_sections (
                        artifact_id, tenant_id, section_id, position, section
                    )
                    SELECT a.artifact_id, a.tenant_id, item->>'section_id', position, item
                    FROM artifact a
                    CROSS JOIN jsonb_array_elements(%s) WITH ORDINALITY AS input(item, position)
                    ON CONFLICT (artifact_id, section_id) DO NOTHING
                )
                SELECT artifact_id, section_count FROM artifact
                """,
                (
                    uuid4(), job.tenant_id, UUID(job.job_id), step_id, extraction.document_id,
                    extraction.taxonomy_id, extraction.taxonomy_version, digest,
                    len(sections), Jsonb(sections),
                ),
            ).fetchone()
            if artifact is None:
                raise ToolInputError("This step already saved different PI section data")
            return artifact["artifact_id"], artifact["section_count"]

    def write_harvest_claims(
        self, job: SharedJob, step_id: str, document_id: str | None,
        claims: list[dict], evidence: list[dict],
    ) -> tuple[UUID, int, int]:
        payload = {"document_id": document_id, "claims": claims, "evidence": evidence}
        digest = sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                raise RetryableError("Job lease was lost before saving Harvest Claims")
            self._check_cancellation_locked(conn, job)
            artifact = conn.execute(
                """
                WITH artifact AS (
                    INSERT INTO agent.workflow_artifacts AS recorded (
                        artifact_id, tenant_id, job_id, step_id, destination,
                        document_id, payload_digest, claim_count, evidence_count
                    )
                    VALUES (%s, %s, %s, %s, 'harvest_claims', %s, %s, %s, %s)
                    ON CONFLICT (tenant_id, job_id, step_id, destination) DO UPDATE
                    SET payload_digest = recorded.payload_digest
                    WHERE recorded.payload_digest = EXCLUDED.payload_digest
                    RETURNING artifact_id, tenant_id, claim_count, evidence_count
                ), saved_claims AS (
                    INSERT INTO agent.workflow_harvest_claims (
                        artifact_id, tenant_id, claim_id, position, claim
                    )
                    SELECT a.artifact_id, a.tenant_id, item->>'claim_id', position, item
                    FROM artifact a
                    CROSS JOIN jsonb_array_elements(%s) WITH ORDINALITY AS input(item, position)
                    ON CONFLICT (artifact_id, claim_id) DO NOTHING
                    RETURNING artifact_id, tenant_id, claim_id
                ), saved_evidence AS (
                    INSERT INTO agent.workflow_claim_evidence (
                        artifact_id, tenant_id, claim_id, position, evidence
                    )
                    SELECT c.artifact_id, c.tenant_id, c.claim_id, (item->>'position')::int, item
                    FROM saved_claims c
                    JOIN jsonb_array_elements(%s) AS input(item) ON item->>'claim_id' = c.claim_id
                    ON CONFLICT (artifact_id, claim_id, position) DO NOTHING
                )
                SELECT artifact_id, claim_count, evidence_count FROM artifact
                """,
                (
                    uuid4(), job.tenant_id, UUID(job.job_id), step_id, document_id,
                    digest, len(claims), len(evidence), Jsonb(claims), Jsonb(evidence),
                ),
            ).fetchone()
            if artifact is None:
                raise ToolInputError("This step already saved different Harvest Claims data")
            return artifact["artifact_id"], artifact["claim_count"], artifact["evidence_count"]

    def has_live_claim(self, job: SharedJob) -> bool:
        with self._transaction(job.tenant_id) as conn:
            return self._lock(conn, job)

    def _cancellation_requested(self, conn: Connection, tenant: int, job_id: UUID) -> bool:
        if not self.cancellation_enabled:
            return False
        # The isolated fixture uses the CMS log written under this same job-row lock.
        return (
            conn.execute(
                """
                SELECT 1 FROM agent.execution_logs
                WHERE tenant_id=%s AND job_id=%s AND step_id IS NULL
                  AND event_code='CANCEL_REQUESTED' AND level='WARN'
                  AND metadata->>'status_at_request' IN ('RUNNING','WAITING_APPROVAL','RESUMING')
                  AND jsonb_typeof(metadata->'requested_by')='number'
                  AND metadata->>'requested_by' ~ '^[1-9][0-9]{0,9}$'
                  AND metadata->'requested_by' <= '2147483647'::jsonb
                LIMIT 1
                """,
                (tenant, job_id),
            ).fetchone()
            is not None
        )

    def _check_cancellation_locked(self, conn: Connection, job: SharedJob) -> None:
        if self._cancellation_requested(conn, job.tenant_id, UUID(job.job_id)):
            raise WorkflowCancelled("Cancellation was requested for this job")

    def check_cancellation(self, job: SharedJob) -> None:
        if self.cancellation_enabled:
            with self._transaction(job.tenant_id) as conn:
                if not self._lock(conn, job):
                    raise WorkflowExecutionError("Cancellation check lost its claim")
                self._check_cancellation_locked(conn, job)

    def published_version(self, job: SharedJob) -> tuple[dict, dict]:
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                raise WorkflowExecutionError("Shared execution lost its claim")
            row = conn.execute(
                """
                SELECT spec_json,spec_sha256,version FROM agent.agent_versions
                WHERE tenant_id=%s AND agent_id=%s AND id=%s
                  AND status IN ('published','deprecated')
                """,
                (job.tenant_id, job.agent_id, job.agent_version_id),
            ).fetchone()
            if row is None:
                raise WorkflowSpecError("Pinned published version is unavailable")
            tools = conn.execute(
                "SELECT name,version,metadata_sha256,uses_llm FROM agent.tool_registry"
            ).fetchall()
            return row, {f"{tool['name']}@{tool['version']}": tool for tool in tools}

    def provider_rows(
        self, job: SharedJob, model_ids: list[UUID], prompt_ids: list[UUID]
    ) -> tuple[list[dict], list[dict]]:
        """Read exactly the pinned, still-active model and prompt rows for the job's tenant."""
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                raise WorkflowExecutionError("Shared execution lost its claim")
            if self.regular_completion:
                row = conn.execute("SELECT agent.regular_worker_provider_rows(%s,%s,%s,%s) AS pins",
                    (UUID(job.job_id), job.lease_token, job.fencing_token, self._worker_id)).fetchone()
                if not row or row["pins"] is None:
                    raise WorkflowExecutionError("CMS provider revisions unavailable for the live claim")
                return row["pins"]["models"], row["pins"]["prompts"]
            models = conn.execute(
                """
                SELECT id,tenant_id,alias,version,provider,model_id,max_tokens_limit
                FROM agent.model_aliases
                WHERE id = ANY(%s) AND is_active AND (tenant_id IS NULL OR tenant_id=%s)
                """,
                (model_ids, job.tenant_id),
            ).fetchall()
            prompts = conn.execute(
                """
                SELECT id,tenant_id,prompt_key,version,system_prompt,prompt_sha256
                FROM agent.prompts
                WHERE id = ANY(%s) AND is_active AND (tenant_id IS NULL OR tenant_id=%s)
                """,
                (prompt_ids, job.tenant_id),
            ).fetchall()
            return models, prompts

    def renew(self, job: SharedJob, lease_seconds: int) -> bool:
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                return False
            return (
                conn.execute(
                    """
                UPDATE agent.execution_jobs SET heartbeat_at=clock_timestamp(),
                    lease_expires_at=clock_timestamp()+%s*interval '1 second',
                    updated_at=clock_timestamp() WHERE """
                    + _LIVE,
                    (lease_seconds, *self._identity(job)),
                ).rowcount
                == 1
            )

    def load_checkpoints(self, job: SharedJob) -> list[dict]:
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                raise WorkflowExecutionError("Shared execution lost its claim")
            return conn.execute(
                """
                SELECT step_id,step_index,tool_name,tool_version,attempt,fencing_token,status,
                    input_payload,output_payload,output_artifact_key
                FROM agent.execution_steps WHERE tenant_id=%s AND job_id=%s ORDER BY step_index
                """,
                (job.tenant_id, UUID(job.job_id)),
            ).fetchall()

    def save_checkpoint(
        self,
        job: SharedJob,
        step_id: str,
        index: int,
        tool: str,
        version: str,
        binding: dict,
        output: StepOutput,
        duration_seconds: float = 0.0,
    ) -> bool:
        status = "SKIPPED" if output is None else "COMPLETED"
        duration = max(0.0, float(duration_seconds))
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                return False
            self._check_cancellation_locked(conn, job)
            # started_at is derived from the database clock so CMS usage durations stay monotonic.
            if (
                conn.execute(
                    """
                INSERT INTO agent.execution_steps(
                    tenant_id,job_id,step_id,step_index,tool_name,tool_version,attempt,
                    fencing_token,status,input_payload,output_payload,started_at,completed_at
                )
                SELECT tenant_id,id,%s,%s,%s,%s,attempt,fencing_token,%s,%s,%s,
                    clock_timestamp()-%s*interval '1 second',clock_timestamp()
                FROM agent.execution_jobs WHERE """
                    + _LIVE
                    + " ON CONFLICT (job_id,step_id) DO NOTHING",
                    (
                        step_id,
                        index,
                        tool,
                        version,
                        status,
                        Jsonb(binding),
                        None if output is None else Jsonb(output),
                        duration,
                        *self._identity(job),
                    ),
                ).rowcount
                != 1
            ):
                return False
            self._log(
                conn,
                job.tenant_id,
                UUID(job.job_id),
                "WORKER_STEP_" + status,
                {
                    "tool": tool,
                    "version": version,
                    "step_index": index,
                    "duration_ms": round(duration * 1000),
                    "attempt": job.attempts,
                    "fencing_token": job.fencing_token,
                },
                step_id=step_id,
            )
            return True

    def suspend_for_approval(
        self, job: SharedJob, step_id: str, index: int, binding: dict, request: ApprovalTaskRequest
    ) -> bool:
        if not self.human_approval_enabled:
            raise WorkflowSpecError("Shared Human Approval is disabled")
        if (request.job_id, request.tenant_id, request.step_id) != (
            job.job_id,
            job.tenant_id,
            step_id,
        ):
            raise WorkflowSpecError("Approval request does not match the live claim")
        if job.attempts >= job.max_attempts:
            raise WorkflowSpecError("No remaining claim attempt for approval resume")
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                return False
            self._check_cancellation_locked(conn, job)
            prefix = conn.execute(
                """
                SELECT step_index,status FROM agent.execution_steps WHERE tenant_id=%s AND job_id=%s
                ORDER BY step_index
                """,
                (job.tenant_id, UUID(job.job_id)),
            ).fetchall()
            if [r["step_index"] for r in prefix] != list(range(index)) or any(
                r["status"] not in {"COMPLETED", "SKIPPED"} for r in prefix
            ):
                raise WorkflowSpecError("Approval requires an intact completed checkpoint prefix")
            task = conn.execute(
                """
                INSERT INTO agent.approval_tasks(
                   tenant_id,job_id,step_id,eligible_roles,eligible_user_ids,request_payload,expires_at
                ) SELECT %s,%s,%s,%s,%s,%s,%s WHERE %s>clock_timestamp()
                RETURNING id,
                    encode(sha256(convert_to(request_payload::text,'UTF8')),'hex') AS digest
                """,
                (
                    job.tenant_id,
                    UUID(job.job_id),
                    step_id,
                    Jsonb(request.eligible_roles),
                    Jsonb(request.eligible_user_ids),
                    Jsonb(request.model_dump(mode="json")),
                    request.expires_at,
                    request.expires_at,
                ),
            ).fetchone()
            if task is None:
                raise WorkflowSpecError("Approval request expired before suspension")
            full_binding = binding | {
                "_agent_approval": {"task_id": str(task["id"]), "request_sha256": task["digest"]},
            }
            conn.execute(
                """
                INSERT INTO agent.execution_steps(
                    tenant_id,job_id,step_id,step_index,tool_name,tool_version,attempt,
                    fencing_token,status,input_payload
                ) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,'WAITING_APPROVAL',%s)
                """,
                (
                    job.tenant_id,
                    UUID(job.job_id),
                    step_id,
                    index,
                    *HUMAN_APPROVAL,
                    job.attempts,
                    job.fencing_token,
                    Jsonb(full_binding),
                ),
            )
            if not conn.execute(
                """
                UPDATE agent.execution_jobs SET status='WAITING_APPROVAL',lease_token=NULL,
                  worker_id=NULL,lease_expires_at=NULL,next_retry_at=NULL,updated_at=clock_timestamp()
                WHERE """
                + _LIVE,
                self._identity(job),
            ).rowcount:
                raise WorkflowExecutionError("Approval suspension lost its lease")
            return True

    def restore_approval_checkpoint(
        self,
        job: SharedJob,
        entry: dict,
        *,
        waiting: bool,
    ) -> dict:
        if not self.human_approval_enabled:
            raise WorkflowSpecError("Shared Human Approval is disabled")
        step_id = entry["step_id"]
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                raise WorkflowExecutionError("Approval restore lost its lease")
            self._check_cancellation_locked(conn, job)
            output = self._approved_output(
                conn, job.tenant_id, UUID(job.job_id), step_id, entry["input_payload"]
            )
            if output is None:
                raise WorkflowSpecError("Approval does not have a bound authorized decision")
            serialized = output.model_dump(mode="json")
            if waiting:
                if not conn.execute(
                    """
                    UPDATE agent.execution_steps SET status='COMPLETED', output_payload=%s,
                        attempt=%s,fencing_token=%s,completed_at=clock_timestamp()
                    WHERE tenant_id=%s AND job_id=%s AND step_id=%s AND status='WAITING_APPROVAL'
                      AND attempt=%s AND fencing_token=%s AND input_payload=%s
                    """,
                    (
                        Jsonb(serialized),
                        job.attempts,
                        job.fencing_token,
                        job.tenant_id,
                        UUID(job.job_id),
                        step_id,
                        entry["attempt"],
                        entry["fencing_token"],
                        Jsonb(entry["input_payload"]),
                    ),
                ).rowcount:
                    raise WorkflowExecutionError("Approval checkpoint could not be restored")
                if not self._lock(conn, job):
                    raise WorkflowExecutionError("Approval restore lost its lease")
            elif entry["output_payload"] != serialized:
                raise WorkflowSpecError("Completed approval checkpoint does not match its decision")
            return serialized

    @staticmethod
    def _log(
        conn: Connection,
        tenant: int,
        job_id: UUID,
        code: str,
        metadata: dict,
        *,
        step_id: str | None = None,
    ) -> None:
        """Write a bounded Worker telemetry row for the existing CMS Logs view.

        Rows are written in the caller's fenced transaction. Codes are a fixed whitelist that
        never overlaps the CMS-owned CANCEL_REQUESTED marker; metadata carries identifiers and
        counters only, never step payloads, document text or provider output.
        """
        level, message = _WORKER_LOG_EVENTS[code]
        conn.execute(
            """
            INSERT INTO agent.execution_logs(
                tenant_id,job_id,step_id,level,event_code,message,metadata
            ) VALUES(%s,%s,%s,%s,%s,%s,%s)
            """,
            (tenant, job_id, step_id, level, code, message, Jsonb(metadata)),
        )

    @staticmethod
    def _event(conn: Connection, tenant: int, job_id: UUID, event_type: str, delay=0) -> None:
        if event_type == "done":
            job = conn.execute(
                """SELECT to_jsonb(j)->>'completion_mode' AS mode FROM agent.execution_jobs j
                   WHERE id=%s AND tenant_id=%s""",
                (job_id, tenant),
            ).fetchone()
            if job and job["mode"] == "database":
                return
        event_id = uuid4()
        conn.execute(
            """
            INSERT INTO agent.outbox_events(
                id,tenant_id,job_id,queue,event_type,payload,next_attempt_at
            )
            VALUES(%s,%s,%s,%s,%s,%s,clock_timestamp()+%s*interval '1 second')
            """,
            (
                event_id,
                tenant,
                job_id,
                "agent-responses" if event_type == "done" else "agent-requests",
                event_type,
                Jsonb({"event_id": str(event_id), "job_id": str(job_id), "type": event_type}),
                delay,
            ),
        )

    @classmethod
    def _result(cls, conn: Connection, tenant: int, job_id: UUID, outcome: str, data: dict | None):
        # D04 checksum/materialization is pending. The smoke path cannot authorize business import.
        conn.execute(
            """
            INSERT INTO agent.execution_results(
                tenant_id,job_id,outcome,result_payload,import_status
            )
            VALUES(%s,%s,%s,%s,'not_applicable')
            """,
            (tenant, job_id, outcome, None if data is None else Jsonb(data)),
        )
        cls._event(conn, tenant, job_id, "done")

    def _finish(
        self, job: SharedJob, data: dict | None, error: str | None, *, cancelled: bool = False
    ) -> bool:
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                return False
            if cancelled:
                if not self._cancellation_requested(conn, job.tenant_id, UUID(job.job_id)):
                    return False
                outcome = "CANCELLED"
            else:
                self._check_cancellation_locked(conn, job)
                outcome = "FAILED" if error else "COMPLETED"
            if not conn.execute(
                """
                UPDATE agent.execution_jobs SET status='COMPLETING', completed_at=clock_timestamp(),
                    lease_token=NULL, lease_expires_at=NULL, error_code=%s, error_message=NULL,
                    worker_id=CASE WHEN %s THEN NULL ELSE worker_id END,
                    error_retryable=false, updated_at=clock_timestamp() WHERE """
                + _LIVE,
                (error, cancelled, *self._identity(job)),
            ).rowcount:
                return False
            self._result(conn, job.tenant_id, UUID(job.job_id), outcome, data)
            metadata = {"attempt": job.attempts, "fencing_token": job.fencing_token}
            if error:
                metadata["error_code"] = error
            self._log(
                conn,
                job.tenant_id,
                UUID(job.job_id),
                {
                    "CANCELLED": "WORKER_JOB_CANCELLED",
                    "FAILED": "WORKER_JOB_FAILED",
                    "COMPLETED": "WORKER_JOB_COMPLETED",
                }[outcome],
                metadata,
            )
            return True

    def cancel(self, job: SharedJob) -> bool:
        return self.cancellation_enabled and self._finish(job, None, None, cancelled=True)

    def _cancel_unleased(self, conn: Connection, tenant: int, job_id: UUID) -> bool:
        # Called under the locked job row by authenticated delivery or expired-lease recovery.
        if not conn.execute(
            """
            UPDATE agent.execution_jobs SET status='COMPLETING', completed_at=clock_timestamp(),
                worker_id=NULL, lease_token=NULL, lease_expires_at=NULL, next_retry_at=NULL,
                error_code=NULL, error_message=NULL, error_retryable=false,
                updated_at=clock_timestamp()
            WHERE id=%s AND tenant_id=%s AND status IN ('PENDING','QUEUED','RUNNING','RESUMING')
              AND (lease_token IS NULL OR lease_expires_at<=clock_timestamp())
            """,
            (job_id, tenant),
        ).rowcount:
            return False
        self._result(conn, tenant, job_id, "CANCELLED", None)
        self._log(conn, tenant, job_id, "WORKER_JOB_CANCELLED", {"reason": "unleased"})
        return True

    def complete(self, job: SharedJob, result: dict) -> bool:
        return self._finish(job, result, None)

    def fail(self, job: SharedJob, error: str, *, dead_letter: bool = False) -> bool:
        return self._finish(job, None, error)

    def schedule_retry(self, job: SharedJob, delay_seconds: float) -> bool:
        with self._transaction(job.tenant_id) as conn:
            if not self._lock(conn, job):
                return False
            self._check_cancellation_locked(conn, job)
            if not conn.execute(
                """
                UPDATE agent.execution_jobs SET status='QUEUED', worker_id=NULL, lease_token=NULL,
                    lease_expires_at=NULL, next_retry_at=clock_timestamp()+%s*interval '1 second',
                    error_retryable=true, updated_at=clock_timestamp() WHERE """
                + _LIVE,
                (delay_seconds, *self._identity(job)),
            ).rowcount:
                return False
            self._event(conn, job.tenant_id, UUID(job.job_id), "start", delay_seconds)
            self._log(
                conn,
                job.tenant_id,
                UUID(job.job_id),
                "WORKER_RETRY_SCHEDULED",
                {
                    "attempt": job.attempts,
                    "max_attempts": job.max_attempts,
                    "fencing_token": job.fencing_token,
                    "delay_ms": round(max(0.0, float(delay_seconds)) * 1000),
                },
            )
            return True

    def scan_tenants(self, purpose: str, *, after: int = 0, limit: int = 100) -> list[int]:
        if purpose not in {"recovery", "responses"} or after < 0 or not 1 <= limit <= 200:
            raise ValueError("Invalid bounded tenant scan")
        if self._regular_tenant is not None:
            return [self._regular_tenant] if self._regular_tenant > after else []
        with self._transaction() as conn:
            return self._scan_tenants(conn, purpose, after, limit)

    @staticmethod
    def _scan_tenants(conn: Connection, purpose: str, after: int, limit: int) -> list[int]:
        rows = conn.execute(
            "SELECT tenant_id FROM agent.worker_scan_tenants_proposed(%s,%s,%s)",
            (purpose, after, limit),
        ).fetchall()
        return [r["tenant_id"] for r in rows]

    def _tenants(self, connection: Connection, purpose: str) -> Iterator[int]:
        if self._regular_tenant is not None:
            yield self._regular_tenant
            return
        after = 0
        while True:
            with self._transaction(connection=connection) as conn:
                page = self._scan_tenants(conn, purpose, after, 100)
            if not page:
                return
            yield from page
            after = page[-1]

    def recover_expired(self) -> int:
        recovered = 0
        with self._connection() as connection:
            for tenant in self._tenants(connection, "recovery"):
                transitions = []
                with self._transaction(tenant, connection=connection) as conn:
                    jobs = conn.execute(
                        """
                        SELECT id, lease_token, fencing_token, attempt, max_attempts
                        FROM agent.execution_jobs
                        WHERE tenant_id=%s AND status IN ('RUNNING','RESUMING')
                          AND lease_expires_at<=clock_timestamp()
                          AND created_at>=COALESCE(%s::timestamptz, '-infinity')
                        ORDER BY lease_expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
                        """,
                        (tenant, self._new_jobs_since),
                    ).fetchall()
                    for row in jobs:
                        if self._cancellation_requested(conn, tenant, row["id"]):
                            if self._cancel_unleased(conn, tenant, row["id"]):
                                transitions.append((row, "cancellation_requested"))
                                recovered += 1
                            continue
                        exhausted = row["attempt"] >= row["max_attempts"]
                        changed = conn.execute(
                            """
                            UPDATE agent.execution_jobs SET status=%s,
                                lease_token=NULL, worker_id=NULL, lease_expires_at=NULL,
                                next_retry_at=NULL, updated_at=clock_timestamp(),
                                error_code='LEASE_EXPIRED', error_retryable=%s,
                                completed_at=CASE WHEN %s THEN clock_timestamp()
                                                  ELSE completed_at END
                            WHERE id=%s AND tenant_id=%s AND fencing_token=%s
                              AND lease_token IS NOT DISTINCT FROM %s
                              AND lease_expires_at<=clock_timestamp()
                              AND status IN ('RUNNING','RESUMING')
                            """,
                            (
                                "COMPLETING" if exhausted else "QUEUED",
                                not exhausted,
                                exhausted,
                                row["id"],
                                tenant,
                                row["fencing_token"],
                                row["lease_token"],
                            ),
                        ).rowcount
                        if changed:
                            if exhausted:
                                self._result(conn, tenant, row["id"], "FAILED", None)
                            else:
                                self._event(conn, tenant, row["id"], "start")
                            self._log(
                                conn,
                                tenant,
                                row["id"],
                                "WORKER_LEASE_RECOVERED",
                                {
                                    "reason": "retry_exhausted" if exhausted else "lease_expired",
                                    "attempt": row["attempt"],
                                    "max_attempts": row["max_attempts"],
                                    "fencing_token": row["fencing_token"],
                                },
                            )
                            transitions.append(
                                (row, "retry_exhausted" if exhausted else "lease_expired")
                            )
                            recovered += 1
                for row, reason in transitions:
                    log_event(
                        logger,
                        "job.recovered",
                        job_id=row["id"],
                        tenant_id=tenant,
                        attempt=row["attempt"],
                        fencing_token=row["fencing_token"],
                        reason=reason,
                    )
        return recovered

    def publish_response(
        self, send: Callable[[SharedEvent], None], *, retry_policy: WorkerRetryPolicy | None = None
    ) -> bool:
        """Publish one due response using a bounded synchronous sender in the locked transaction."""
        with self._connection() as connection:
            for tenant in self._tenants(connection, "responses"):
                with self._transaction(tenant, connection=connection) as conn:
                    row = conn.execute(
                        """
                        SELECT id,job_id,payload,attempts FROM agent.outbox_events
                        WHERE tenant_id=%s AND queue='agent-responses' AND event_type='done'
                          AND status='PENDING' AND published_at IS NULL
                          AND next_attempt_at<=clock_timestamp()
                          AND EXISTS (SELECT 1 FROM agent.execution_jobs j
                                      WHERE j.id=outbox_events.job_id AND j.tenant_id=outbox_events.tenant_id
                                        AND j.created_at>=COALESCE(%s::timestamptz, '-infinity'))
                        ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
                        """,
                        (tenant, self._new_jobs_since),
                    ).fetchone()
                    if row is None:
                        continue
                    event = SharedEvent(event_id=row["id"], job_id=row["job_id"], type="done")
                    if row["payload"] != event.model_dump(mode="json"):
                        raise WorkflowSpecError("Noncanonical completion outbox payload")
                    try:
                        send(event)
                    except RetryableError:
                        if retry_policy is None:
                            raise
                        attempt = row["attempts"] + 1
                        conn.execute(
                            """
                            UPDATE agent.outbox_events SET status=%s, attempts=%s,
                                next_attempt_at=clock_timestamp()+%s*interval '1 second',
                                last_error='SQS_TRANSIENT_SEND'
                            WHERE tenant_id=%s AND id=%s
                            """,
                            (
                                "FAILED" if attempt >= retry_policy.max_attempts else "PENDING",
                                attempt,
                                retry_policy.delay_after(attempt),
                                tenant,
                                event.event_id,
                            ),
                        )
                        return True
                    conn.execute(
                        """
                        UPDATE agent.outbox_events SET status='DISPATCHED', attempts=attempts+1,
                            published_at=clock_timestamp(), dispatched_at=clock_timestamp(),
                            last_error=NULL
                        WHERE tenant_id=%s AND id=%s
                        """,
                        (tenant, event.event_id),
                    )
                log_event(
                    logger,
                    "completion.dispatched",
                    tenant_id=tenant,
                    job_id=event.job_id,
                    event_id=event.event_id,
                    publish_attempt=row["attempts"] + 1,
                )
                return True
        return False
