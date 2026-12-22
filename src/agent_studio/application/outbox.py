import asyncio
import logging
from collections.abc import Awaitable, Callable
from time import monotonic

from agent_studio.core.config import DEFAULT_DISPATCH, DEFAULT_WORKER_RETRY, DispatchPolicy
from agent_studio.core.telemetry import log_event, log_retry_transition
from agent_studio.ports.job_queue import (
    CompletionMessage,
    DeadLetterMessage,
    DeadLetterQueue,
    JobQueue,
    ResponseQueue,
)
from agent_studio.ports.job_store import JobStore

logger = logging.getLogger(__name__)


async def publish_next(
    store: JobStore,
    queue: JobQueue,
    *,
    max_attempts: int = DEFAULT_WORKER_RETRY.max_attempts,
    dead_letters: DeadLetterQueue | None = None,
    responses: ResponseQueue | None = None,
    outbox_lease_seconds: int = DEFAULT_DISPATCH.outbox_lease_seconds,
) -> bool:
    recovered = await asyncio.to_thread(store.recover_expired, max_attempts)
    for job in recovered:
        log_retry_transition(
            logger,
            delay_seconds=0 if job.status == "queued" else None,
            job_id=job.job_id,
            workflow_id=job.workflow_id,
            workflow_version=job.workflow_version,
            attempt=job.attempt,
            attempt_in_run=job.attempt_in_run,
            error_type="LeaseExpired",
        )
    delivery = await asyncio.to_thread(
        store.claim_outbox,
        include_dead_letters=dead_letters is not None,
        include_responses=responses is not None,
        lease_seconds=outbox_lease_seconds,
    )
    if delivery is None:
        return False

    is_dead_letter = delivery.destination == "dead_letter"
    fields = {
        "job_id": delivery.job_id,
        "event_id": delivery.event_id,
        "outbox_attempt": delivery.attempt,
        "destination": delivery.destination,
    }
    if delivery.attempt > 1:
        log_event(
            logger, "outbox.reclaimed", metrics={"OutboxClaimsRecovered": (1, "Count")}, **fields
        )
    try:
        if is_dead_letter:
            assert dead_letters is not None
            await dead_letters.publish(
                DeadLetterMessage(job_id=delivery.job_id, event_id=delivery.event_id)
            )
        elif delivery.destination == "response":
            assert responses is not None
            await responses.publish(
                CompletionMessage(job_id=delivery.job_id, event_id=str(delivery.event_id))
            )
        else:
            await queue.publish(delivery.job_id)
    except Exception as exc:
        event = "dead_letter.publish_failed" if is_dead_letter else "outbox.publish_failed"
        metrics = {"DeadLetterPublishFailures": (1, "Count")} if is_dead_letter else None
        if delivery.destination == "response":
            event = "completion.publish_failed"
            metrics = {"CompletionPublishFailures": (1, "Count")}
        log_event(
            logger,
            event,
            level=logging.WARNING,
            metrics=metrics,
            error_type=type(exc).__name__,
            **fields,
        )
    else:
        recorded = await asyncio.to_thread(store.mark_published, delivery)
        if recorded and is_dead_letter:
            log_event(
                logger,
                "dead_letter.published",
                metrics={"DeadLetterMessagesPublished": (1, "Count")},
                **fields,
            )
    return True


async def reconcile_queued_dispatches(store: JobStore, pickup_timeout_seconds: int) -> int:
    repairs = await asyncio.to_thread(store.reconcile_dispatches, pickup_timeout_seconds)
    for repair in repairs:
        log_event(
            logger,
            "job.dispatch_reconciled",
            metrics={"QueuedJobsReconciled": (1, "Count")},
            job_id=repair.job_id,
            event_id=repair.event_id,
            replaces_event_id=repair.replaces_event_id,
        )
    return len(repairs)


def publisher_operation(
    store: JobStore,
    queue: JobQueue,
    *,
    dispatch: DispatchPolicy = DEFAULT_DISPATCH,
    max_attempts: int = DEFAULT_WORKER_RETRY.max_attempts,
    dead_letters: DeadLetterQueue | None = None,
    responses: ResponseQueue | None = None,
) -> Callable[[], Awaitable[bool]]:
    next_reconciliation = 0.0

    async def tick() -> bool:
        nonlocal next_reconciliation
        if monotonic() >= next_reconciliation:
            await reconcile_queued_dispatches(store, dispatch.pickup_timeout_seconds)
            next_reconciliation = monotonic() + dispatch.reconcile_interval_seconds
        return await publish_next(
            store,
            queue,
            max_attempts=max_attempts,
            dead_letters=dead_letters,
            responses=responses,
            outbox_lease_seconds=dispatch.outbox_lease_seconds,
        )

    return tick
