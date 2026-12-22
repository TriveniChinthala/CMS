import asyncio
from contextlib import contextmanager
from threading import Event
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from agent_studio.core.config import WorkerRetryPolicy
from agent_studio.worker import shared_service
from agent_studio.worker.shared_execution import process_shared_next


@pytest.mark.asyncio
async def test_shared_shutdown_keeps_transport_open_while_response_send_is_in_flight(monkeypatch):
    sender_started = Event()
    release_sender = Event()
    clients_closed = Event()

    def publish_response(*args, **kwargs):
        sender_started.set()
        assert release_sender.wait(timeout=4)
        assert not clients_closed.is_set()
        return True

    @contextmanager
    def build_service(_settings, **_composition):
        store = SimpleNamespace(recover_expired=lambda: 0, publish_response=publish_response)
        try:
            yield store, None, SimpleNamespace(publish=None), None
        finally:
            clients_closed.set()

    async def consume(*args, **kwargs):
        await asyncio.Future()

    monkeypatch.setattr(shared_service, "build_shared_service", build_service)
    monkeypatch.setattr(shared_service, "process_shared_next", consume)
    retry = WorkerRetryPolicy(initial_seconds=0, max_seconds=0)
    settings = SimpleNamespace(
        retry=retry,
        response_retry=retry,
        lease_seconds=15,
        heartbeat_seconds=5,
        recovery_seconds=10,
        response_seconds=1,
        shutdown_seconds=0,
    )
    stop = asyncio.Event()
    service = asyncio.create_task(shared_service.run_shared_service(settings, stop=stop))
    try:
        assert await asyncio.to_thread(sender_started.wait, 2)
        stop.set()
        # The drain expires immediately. A blocking send still owns the client.
        done, _ = await asyncio.wait({service}, timeout=0.15)
        assert not done and not clients_closed.is_set()
    finally:
        release_sender.set()
        await asyncio.wait_for(service, timeout=2)
    assert clients_closed.is_set()


@pytest.mark.asyncio
async def test_worker_does_not_poll_when_stop_is_already_set():
    stop = asyncio.Event()
    stop.set()
    queue = SimpleNamespace(receive=AsyncMock(return_value=None))
    assert not await process_shared_next(None, queue, None, stop=stop)
    queue.receive.assert_not_awaited()
