from contextlib import contextmanager
from uuid import uuid4

from psycopg import connect
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from agent_studio.adapters.postgres_errors import _retry_postgres_connection_errors
from agent_studio.contracts.workflow import StepOutput, WorkflowSpec
from agent_studio.core.config import DEFAULT_DISPATCH, DEFAULT_WORKER_RETRY
from agent_studio.core.exceptions import (
    JobSubmissionConflict,
    WorkflowPublishConflict,
    WorkflowSpecError,
)
from agent_studio.ports.job_queue import DeadLetterMessage
from agent_studio.ports.job_store import (
    Job,
    LeaseRecovery,
    OutboxDelivery,
    PipelineBacklog,
    ReconciledDispatch,
    ReplayResult,
)

_JOB_COLUMNS = (
    "job_id, workflow_id, workflow_version, published_workflow_version, "
    "inputs, status, attempts, retry_attempt_offset, retry_at, result, error"
)
_OWNED_JOB = """
    WHERE job_id = %s AND status = 'running' AND attempts = %s
      AND lease_expires_at > statement_timestamp()
"""


class PostgresJobStore:
    def __init__(self, dsn: str, *, completion_events: bool = False) -> None:
        self._dsn = dsn
        self._completion_events = completion_events

    def _connect(self):
        return connect(self._dsn, row_factory=dict_row, connect_timeout=5)

    @contextmanager
    def _checkpoint_connection(self):
        with (
            _retry_postgres_connection_errors("Temporary PostgreSQL checkpoint connection failure"),
            self._connect() as conn,
        ):
            yield conn

    def get_workflow(self, workflow_id: str, version: int) -> WorkflowSpec | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT definition FROM agent.published_workflows "
                "WHERE workflow_id = %s AND version = %s",
                (workflow_id, version),
            ).fetchone()
        return WorkflowSpec.model_validate(row["definition"]) if row else None

    def publish_workflow(self, spec: WorkflowSpec) -> bool:
        definition = Jsonb(spec.model_dump(mode="json"))
        with self._connect() as conn:
            inserted = conn.execute(
                """
                INSERT INTO agent.published_workflows (workflow_id, version, definition)
                VALUES (%s, %s, %s) ON CONFLICT DO NOTHING
                """,
                (spec.id, spec.version, definition),
            ).rowcount
            if inserted:
                return True

            same = conn.execute(
                """
                SELECT definition = %s AS same FROM agent.published_workflows
                WHERE workflow_id = %s AND version = %s
                """,
                (definition, spec.id, spec.version),
            ).fetchone()
            if not same or not same["same"]:
                raise WorkflowPublishConflict(
                    "Workflow version already exists with a different definition"
                )
            return False

    def submit(
        self,
        workflow_id: str,
        workflow_version: int,
        inputs: dict,
        *,
        idempotency_key: str | None = None,
        published: bool = False,
    ) -> Job:
        job_id = str(uuid4())
        payload = Jsonb(inputs)
        published_version = workflow_version if published else None
        with self._connect() as conn:
            row = conn.execute(
                f"""
                INSERT INTO agent.jobs
                    (job_id, workflow_id, workflow_version, inputs, idempotency_key,
                     published_workflow_version)
                VALUES (%s, %s, %s, %s, %s, %s)
                ON CONFLICT (idempotency_key) DO NOTHING
                RETURNING {_JOB_COLUMNS}
                """,
                (
                    job_id,
                    workflow_id,
                    workflow_version,
                    payload,
                    idempotency_key,
                    published_version,
                ),
            ).fetchone()
            if row is not None:
                conn.execute("INSERT INTO agent.outbox (job_id) VALUES (%s)", (job_id,))
            else:
                # A fresh READ COMMITTED statement can see the concurrent winning insert.
                row = conn.execute(
                    f"""
                    SELECT {_JOB_COLUMNS} FROM agent.jobs
                    WHERE idempotency_key = %s AND workflow_id = %s
                      AND workflow_version = %s AND inputs = %s
                      AND published_workflow_version IS NOT DISTINCT FROM %s
                    """,
                    (idempotency_key, workflow_id, workflow_version, payload, published_version),
                ).fetchone()
                if row is None:
                    raise JobSubmissionConflict("Idempotency-Key already used for a different job")
            return Job.model_validate(row)

    def get(self, job_id: str) -> Job | None:
        with self._connect() as conn:
            row = conn.execute(
                f"SELECT {_JOB_COLUMNS} FROM agent.jobs WHERE job_id = %s", (job_id,)
            ).fetchone()
            return Job.model_validate(row) if row else None

    def claim(self, job_id: str, lease_seconds: int) -> Job | None:
        with self._connect() as conn:
            row = conn.execute(
                f"""
                UPDATE agent.jobs
                SET status = 'running', attempts = attempts + 1,
                    lease_expires_at = statement_timestamp() + %s * interval '1 second',
                    retry_at = NULL,
                    updated_at = statement_timestamp()
                WHERE job_id = %s AND status = 'queued'
                  AND (retry_at IS NULL OR retry_at <= statement_timestamp())
                RETURNING {_JOB_COLUMNS}
                """,
                (lease_seconds, job_id),
            ).fetchone()
            return Job.model_validate(row) if row else None

    def renew(self, job: Job, lease_seconds: int) -> bool:
        with self._connect() as conn:
            return (
                conn.execute(
                    """
                UPDATE agent.jobs
                SET lease_expires_at = statement_timestamp() + %s * interval '1 second',
                    updated_at = statement_timestamp()
                """
                    + _OWNED_JOB,
                    (lease_seconds, job.job_id, job.attempts),
                ).rowcount
                == 1
            )

    def complete(self, job: Job, result: dict) -> bool:
        destination = "response" if self._completion_events else None
        return self._finish(job, "completed", Jsonb(result), None, destination=destination)

    def fail(self, job: Job, error: str, *, dead_letter: bool = False) -> bool:
        destination = "dead_letter" if dead_letter else None
        return self._finish(job, "failed", None, error, destination=destination)

    def schedule_retry(self, job: Job, delay_seconds: float) -> bool:
        with self._connect() as conn:
            return (
                conn.execute(
                    """
                    WITH requeued AS (
                        UPDATE agent.jobs
                        SET status = 'queued', lease_expires_at = NULL,
                            retry_at = statement_timestamp() + %s * interval '1 second',
                            updated_at = statement_timestamp()
                    """
                    + _OWNED_JOB
                    + """
                        RETURNING job_id, retry_at
                    )
                    INSERT INTO agent.outbox (job_id, available_at, ready_at)
                    SELECT job_id, retry_at, retry_at FROM requeued
                    """,
                    (delay_seconds, job.job_id, job.attempts),
                ).rowcount
                == 1
            )

    def load_checkpoints(self, job: Job, definition_digest: str) -> dict[str, StepOutput]:
        with self._checkpoint_connection() as conn:
            rows = conn.execute(
                """
                SELECT step_id, definition_digest, output
                FROM agent.step_checkpoints WHERE job_id = %s
                """,
                (job.job_id,),
            ).fetchall()
        if any(row["definition_digest"] != definition_digest for row in rows):
            raise WorkflowSpecError("The workflow definition differs from its saved checkpoints")
        return {row["step_id"]: row["output"] for row in rows}

    def save_checkpoint(
        self, job: Job, definition_digest: str, step_id: str, output: StepOutput
    ) -> bool:
        # Lock the job row so recovery cannot move it to another attempt during this write.
        with self._checkpoint_connection() as conn:
            saved = conn.execute(
                """
                WITH owned AS (
                    SELECT job_id, lease_expires_at FROM agent.jobs
                    WHERE job_id = %s AND status = 'running' AND attempts = %s
                    FOR UPDATE
                )
                INSERT INTO agent.step_checkpoints (job_id, step_id, definition_digest, output)
                SELECT job_id, %s, %s, %s FROM owned
                WHERE lease_expires_at > clock_timestamp()
                ON CONFLICT (job_id, step_id) DO NOTHING
                RETURNING step_id
                """,
                (
                    job.job_id,
                    job.attempts,
                    step_id,
                    definition_digest,
                    None if output is None else Jsonb(output),
                ),
            ).fetchone()
            return saved is not None

    def _finish(
        self,
        job: Job,
        status: str,
        result: Jsonb | None,
        error: str | None,
        *,
        destination: str | None = None,
    ) -> bool:
        with self._connect() as conn:
            recorded = (
                conn.execute(
                    """
                UPDATE agent.jobs SET status = %s, result = %s, error = %s,
                    lease_expires_at = NULL, updated_at = statement_timestamp()
                """
                    + _OWNED_JOB,
                    (status, result, error, job.job_id, job.attempts),
                ).rowcount
                == 1
            )
            if recorded and destination is not None:
                conn.execute(
                    "INSERT INTO agent.outbox (job_id, destination) VALUES (%s, %s)",
                    (job.job_id, destination),
                )
            return recorded

    def recover_expired(
        self, max_attempts: int = DEFAULT_WORKER_RETRY.max_attempts
    ) -> list[LeaseRecovery]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                WITH expired AS (
                    SELECT job_id FROM agent.jobs
                    WHERE status = 'running' AND lease_expires_at <= statement_timestamp()
                    ORDER BY lease_expires_at, job_id
                    LIMIT 100 FOR UPDATE SKIP LOCKED
                ), recovered AS (
                    UPDATE agent.jobs AS j
                    SET status = CASE WHEN j.attempts - j.retry_attempt_offset < %s
                                     THEN 'queued' ELSE 'failed' END,
                        error = CASE WHEN j.attempts - j.retry_attempt_offset >= %s
                                     THEN 'Worker lease expired' END,
                        lease_expires_at = NULL, updated_at = statement_timestamp()
                    FROM expired WHERE j.job_id = expired.job_id
                    RETURNING j.job_id, j.status, j.workflow_id, j.workflow_version,
                              j.attempts AS attempt,
                              j.attempts - j.retry_attempt_offset AS attempt_in_run
                ), enqueued AS (
                    INSERT INTO agent.outbox (job_id, destination)
                    SELECT job_id, CASE WHEN status = 'queued' THEN 'request' ELSE 'dead_letter' END
                    FROM recovered RETURNING job_id
                )
                SELECT recovered.* FROM recovered JOIN enqueued USING (job_id)
                """,
                (max_attempts, max_attempts),
            ).fetchall()
        return [LeaseRecovery(**row) for row in rows]

    def pipeline_backlog(self, queued_age_seconds: int, outbox_age_seconds: int) -> PipelineBacklog:
        with self._connect() as conn:
            conn.execute("SET LOCAL statement_timeout = '5s'")
            row = conn.execute(
                """
                WITH queued AS (
                    SELECT greatest(updated_at, retry_at) AS eligible_at
                    FROM agent.jobs
                    WHERE status = 'queued'
                      AND (retry_at IS NULL OR retry_at <= statement_timestamp())
                ), job_health AS (
                    SELECT count(*) FILTER (
                        WHERE eligible_at <= statement_timestamp() - %s * interval '1 second'
                    ) AS old_queued_jobs,
                    coalesce(extract(epoch FROM statement_timestamp() - min(eligible_at)), 0)
                        ::double precision AS oldest_queued_seconds
                    FROM queued
                ), outbox_health AS (
                    SELECT count(*) FILTER (
                        WHERE ready_at <= statement_timestamp() - %s * interval '1 second'
                    ) AS stuck_outbox_events,
                    coalesce(extract(epoch FROM statement_timestamp() - min(ready_at)), 0)
                        ::double precision AS oldest_outbox_seconds
                    FROM agent.outbox
                    WHERE published_at IS NULL AND ready_at <= statement_timestamp()
                )
                SELECT * FROM job_health CROSS JOIN outbox_health
                """,
                (queued_age_seconds, outbox_age_seconds),
            ).fetchone()
        return PipelineBacklog(**row)

    def reconcile_dispatches(self, pickup_timeout_seconds: int) -> list[ReconciledDispatch]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                WITH cutoff AS (
                    SELECT statement_timestamp() - %s * interval '1 second' AS threshold
                ), stale AS (
                    SELECT j.job_id, latest.event_id
                    FROM agent.jobs AS j
                    CROSS JOIN LATERAL (
                        SELECT event_id, published_at FROM agent.outbox
                        WHERE job_id = j.job_id AND destination = 'request'
                        ORDER BY event_id DESC LIMIT 1
                    ) AS latest
                    CROSS JOIN cutoff
                    WHERE j.status = 'queued'
                      AND j.updated_at <= cutoff.threshold
                      AND (j.retry_at IS NULL OR j.retry_at <= statement_timestamp())
                      AND latest.published_at >= j.updated_at
                      AND latest.published_at <= cutoff.threshold
                      AND NOT EXISTS (
                          SELECT 1 FROM agent.outbox AS pending
                          WHERE pending.job_id = j.job_id AND pending.destination = 'request'
                            AND pending.published_at IS NULL
                      )
                    ORDER BY j.updated_at, j.job_id
                    LIMIT 100 FOR UPDATE OF j SKIP LOCKED
                )
                INSERT INTO agent.outbox (job_id, replaces_event_id)
                SELECT job_id, event_id FROM stale
                ON CONFLICT (replaces_event_id) DO NOTHING
                RETURNING event_id, job_id, replaces_event_id
                """,
                (pickup_timeout_seconds,),
            ).fetchall()
        return [ReconciledDispatch(**row) for row in rows]

    def claim_outbox(
        self,
        *,
        include_dead_letters: bool = False,
        include_responses: bool = False,
        lease_seconds: int = DEFAULT_DISPATCH.outbox_lease_seconds,
    ) -> OutboxDelivery | None:
        with self._connect() as conn:
            row = conn.execute(
                """
                WITH pending AS (
                    SELECT event_id FROM agent.outbox
                    WHERE published_at IS NULL AND available_at <= statement_timestamp()
                      AND (destination = 'request'
                           OR (%s AND destination = 'dead_letter')
                           OR (%s AND destination = 'response'))
                    ORDER BY available_at, event_id
                    LIMIT 1 FOR UPDATE SKIP LOCKED
                )
                UPDATE agent.outbox AS o SET attempt = attempt + 1,
                    available_at = statement_timestamp() + %s * interval '1 second'
                FROM pending WHERE o.event_id = pending.event_id
                RETURNING o.event_id, o.job_id, o.attempt, o.destination
                """,
                (include_dead_letters, include_responses, lease_seconds),
            ).fetchone()
            return OutboxDelivery(**row) if row else None

    def mark_published(self, delivery: OutboxDelivery) -> bool:
        with self._connect() as conn:
            return (
                conn.execute(
                    """
                UPDATE agent.outbox SET published_at = statement_timestamp()
                WHERE event_id = %s AND attempt = %s AND published_at IS NULL
                """,
                    (delivery.event_id, delivery.attempt),
                ).rowcount
                == 1
            )

    def replay_dead_letter(self, message: DeadLetterMessage) -> ReplayResult:
        with self._connect() as conn:
            event = conn.execute(
                """
                SELECT published_at, replayed_at FROM agent.outbox
                WHERE event_id = %s AND job_id = %s AND destination = 'dead_letter'
                FOR UPDATE
                """,
                (message.event_id, message.job_id),
            ).fetchone()
            if event is None or event["published_at"] is None:
                return "unavailable"
            if event["replayed_at"] is not None:
                return "already_replayed"

            # Keep the lifetime attempt number so older lease owners cannot write after replay.
            queued = conn.execute(
                """
                UPDATE agent.jobs
                SET status = 'queued', error = NULL, retry_attempt_offset = attempts,
                    updated_at = statement_timestamp()
                WHERE job_id = %s AND status = 'failed'
                """,
                (message.job_id,),
            ).rowcount
            if not queued:
                return "unavailable"

            conn.execute(
                "UPDATE agent.outbox SET replayed_at = statement_timestamp() WHERE event_id = %s",
                (message.event_id,),
            )
            conn.execute("INSERT INTO agent.outbox (job_id) VALUES (%s)", (message.job_id,))
            return "replayed"
