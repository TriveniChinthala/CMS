import asyncio
import logging
from collections.abc import Awaitable, Callable
from time import perf_counter
from typing import Protocol

from agent_studio.contracts.shared_worker import SharedJob
from agent_studio.contracts.workflow import WorkflowSuspended
from agent_studio.core.config import DEFAULT_WORKER_RETRY, WorkerRetryPolicy
from agent_studio.core.exceptions import RetryableError, WorkflowCancelled
from agent_studio.core.telemetry import log_event, log_retry_transition
from agent_studio.ports.job_queue import JobQueue
from agent_studio.ports.job_store import Job, JobStore, WorkflowRunner

logger = logging.getLogger(__name__)
LEASE_SECONDS = 60


class ClaimedJobStore[JobT: Job](Protocol):
    def renew(self, job: JobT, lease_seconds: int) -> bool: ...
    def schedule_retry(self, job: JobT, delay_seconds: float) -> bool: ...
    def fail(self, job: JobT, error: str, *, dead_letter: bool = False) -> bool: ...
    def complete(self, job: JobT, result: dict) -> bool: ...


async def process_next(
    store: JobStore,
    queue: JobQueue,
    run: WorkflowRunner,
    *,
    retry_policy: WorkerRetryPolicy = DEFAULT_WORKER_RETRY,
) -> bool:
    delivery = await queue.receive()
    if delivery is None:
        return False

    job = await asyncio.to_thread(store.claim, delivery.job_id, LEASE_SECONDS)
    if job is None:
        existing = await asyncio.to_thread(store.get, delivery.job_id)
        if existing is None:
            logger.warning("SQS delivery refers to an unknown job: %s", delivery.job_id)
            return True
        if existing.status == "queued" and existing.retry_at is None:
            return True
    await queue.acknowledge(delivery)
    if job is None:
        return True
    return await execute_claimed(
        store, job, run, retry_policy=retry_policy, lease_seconds=LEASE_SECONDS
    )


async def execute_claimed[JobT: Job](
    store: ClaimedJobStore[JobT],
    job: JobT,
    run: Callable[[JobT], Awaitable[dict | WorkflowSuspended]],
    *,
    retry_policy: WorkerRetryPolicy,
    lease_seconds: int,
    heartbeat_seconds: float | None = None,
    cancel: Callable[[JobT], bool] | None = None,
) -> bool:
    started = perf_counter()
    fields = {
        "job_id": job.job_id,
        "workflow_id": job.workflow_id,
        "workflow_version": job.workflow_version,
        "attempt": job.attempts,
        "attempt_in_run": job.attempts_since_replay,
    }
    if isinstance(job, SharedJob):
        fields.update(tenant_id=job.tenant_id, fencing_token=job.fencing_token)
    if heartbeat_seconds is None:
        heartbeat_seconds = lease_seconds / 3
    if not await asyncio.to_thread(store.renew, job, lease_seconds):
        logger.warning(
            "Job %s lost its lease before the workflow started",
            job.job_id,
            extra={
                "fields": {
                    "event": "job.lease_lost",
                    **fields,
                    "duration_seconds": perf_counter() - started,
                }
            },
        )
        return True

    task = asyncio.create_task(run(job))
    try:
        while not task.done():
            done, _ = await asyncio.wait({task}, timeout=heartbeat_seconds)
            if not done and not await asyncio.to_thread(store.renew, job, lease_seconds):
                logger.warning(
                    "Worker lost the lease for job %s",
                    job.job_id,
                    extra={
                        "fields": {
                            "event": "job.lease_lost",
                            **fields,
                            "duration_seconds": perf_counter() - started,
                        }
                    },
                )
                return True

        try:
            result = task.result()
        except WorkflowCancelled:
            raise
        except Exception as exc:
            error = type(exc).__name__
            retryable = isinstance(exc, RetryableError)
            failure_fields = {
                **fields,
                "duration_seconds": perf_counter() - started,
                "error_type": error,
            }
            if retryable and job.attempts_since_replay < retry_policy.max_attempts:
                delay = retry_policy.delay_after(job.attempts_since_replay)
                recorded = await asyncio.to_thread(store.schedule_retry, job, delay)
                if recorded:
                    log_retry_transition(logger, delay_seconds=delay, **failure_fields)
            else:
                recorded = await asyncio.to_thread(store.fail, job, error, dead_letter=retryable)
                if recorded and retryable:
                    log_retry_transition(logger, delay_seconds=None, **failure_fields)
                elif recorded:
                    log_event(logger, "job.failed", level=logging.ERROR, **failure_fields)
        else:
            if isinstance(result, WorkflowSuspended):
                log_event(
                    logger, "job.suspended", duration_seconds=perf_counter() - started, **fields
                )
                return True
            recorded = await asyncio.to_thread(store.complete, job, result)
            if recorded and isinstance(job, SharedJob):
                log_event(
                    logger,
                    "job.result_committed",
                    duration_seconds=perf_counter() - started,
                    **fields,
                )
        if not recorded:
            logger.warning(
                "Worker could not record a result for expired job %s",
                job.job_id,
                extra={
                    "fields": {
                        "event": "job.lease_lost",
                        **fields,
                        "duration_seconds": perf_counter() - started,
                    }
                },
            )
        return True
    except WorkflowCancelled:
        if cancel is None:
            raise
        if await asyncio.to_thread(cancel, job):
            log_event(
                logger,
                "job.cancellation_committed",
                duration_seconds=perf_counter() - started,
                **fields,
            )
        else:
            logger.warning("Worker could not confirm cancellation for job %s", job.job_id)
        return True
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
