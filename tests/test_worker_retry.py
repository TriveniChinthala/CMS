import asyncio
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from agent_studio.core.config import Settings, WorkerRetryPolicy
from agent_studio.core.exceptions import RetryableError, ToolInputError
from agent_studio.ports.job_queue import JobDelivery, JobQueue
from agent_studio.ports.job_store import Job, JobStore
from agent_studio.worker.__main__ import _serve
from agent_studio.worker.job_worker import process_next


def test_configurable_exponential_backoff_is_capped(monkeypatch):
    monkeypatch.setenv(
        "AGENT_STUDIO_WORKER_RETRY", '{"max_attempts":6,"initial_seconds":2,"max_seconds":5}'
    )
    policy = Settings().worker_retry
    assert policy.max_attempts == 6
    assert [policy.delay_after(attempt) for attempt in range(1, 6)] == [2, 4, 5, 5, 5]
    with pytest.raises(ValidationError, match="max_seconds must be at least initial_seconds"):
        WorkerRetryPolicy(initial_seconds=10, max_seconds=5)


@pytest.mark.parametrize(("error", "attempts"), [(ToolInputError, 1), (RetryableError, 2)])
async def test_worker_marks_permanent_and_exhausted_failures_terminal(error, attempts):
    job = Job(
        job_id="job",
        workflow_id="test",
        workflow_version=1,
        inputs={},
        status="running",
        attempts=attempts,
        result=None,
        error=None,
    )
    queue = AsyncMock()
    queue.receive.return_value = JobDelivery(job_id=job.job_id, receipt="receipt")
    store = Mock(spec=JobStore)
    store.claim.return_value = job
    run = AsyncMock(side_effect=error("test failure"))

    assert await process_next(store, queue, run, retry_policy=WorkerRetryPolicy(max_attempts=2))

    queue.acknowledge.assert_awaited_once()
    store.fail.assert_called_once_with(job, error.__name__, dead_letter=error is RetryableError)
    store.schedule_retry.assert_not_called()


async def test_worker_shutdown_while_waiting_for_delivery():
    waiting = asyncio.Event()
    cancelled = asyncio.Event()
    store = Mock(spec=JobStore)
    runner = AsyncMock()
    queue = AsyncMock(spec=JobQueue)

    async def receive():
        waiting.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    queue.receive.side_effect = receive
    service = asyncio.create_task(_serve(lambda: process_next(store, queue, runner), once=False))
    try:
        await asyncio.wait_for(waiting.wait(), timeout=5)
    finally:
        service.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(service, timeout=5)
    assert cancelled.is_set()
    queue.receive.assert_awaited_once()
    store.claim.assert_not_called()
    runner.assert_not_awaited()
