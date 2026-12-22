"""Polling lifecycle shared by the existing worker commands."""

import asyncio
import logging
from collections.abc import Awaitable, Callable

from agent_studio.core.config import WorkerRetryPolicy
from agent_studio.core.exceptions import RetryableError

logger = logging.getLogger(__name__)


async def _pause(seconds: float, stop: asyncio.Event | None) -> None:
    if stop is None:
        await asyncio.sleep(seconds)
    else:
        try:
            await asyncio.wait_for(stop.wait(), timeout=seconds)
        except TimeoutError:
            pass


async def serve(
    operation: Callable[[], Awaitable[bool]],
    once: bool = False,
    *,
    stop: asyncio.Event | None = None,
    interval: float = 1,
    periodic: bool = False,
    retry: WorkerRetryPolicy | None = None,
) -> None:
    if once:
        await operation()
        return
    failures = 0
    while stop is None or not stop.is_set():
        try:
            worked = await operation()
        except RetryableError:
            failures += 1
            if retry is None or failures >= retry.max_attempts:
                raise
            logger.warning("Temporary worker service failure in %s", operation.__name__)
            await _pause(retry.delay_after(failures), stop)
        else:
            failures = 0
            if periodic or not worked:
                await _pause(interval, stop)
