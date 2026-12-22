"""Tiny async retry helper for external HTTP calls (RAG, classifier, Veeva).

LLM calls are NOT retried here - the OpenAI/Azure SDK handles those. This covers
the plain httpx calls that have no built-in retry, with a configurable count and
exponential backoff (``backoff=1.0`` keeps the old fixed-interval behaviour).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TypeVar

log = logging.getLogger(__name__)

T = TypeVar("T")


async def async_retry(
    call: Callable[[], Awaitable[T]],
    *,
    retries: int,
    wait_seconds: float,
    backoff: float = 1.0,
    max_wait: float = 0.0,
    what: str = "request",
    exclude_exceptions: tuple[type[Exception], ...] | None = None,
) -> T:
    """Await ``call``; on failure retry up to ``retries`` times with backoff.

    The delay before retry ``n`` (1-based) is
    ``wait_seconds * backoff ** (n - 1)``, capped at ``max_wait`` when > 0.
    ``backoff=1.0`` gives a fixed interval; ``backoff=2.0`` doubles each time.
    Re-raises the last error if all attempts fail or matches exclude_exceptions.
    """
    attempt = 0
    while True:
        try:
            return await call()
        except Exception as e:  # noqa: BLE001 - retry any transient failure
            attempt += 1
            if attempt > retries or (exclude_exceptions and isinstance(e, exclude_exceptions)):
                raise
            delay = wait_seconds * (backoff ** (attempt - 1))
            if max_wait > 0:
                delay = min(delay, max_wait)
            log.warning(
                "%s failed (attempt %d/%d); retrying in %.1fs",
                what, attempt, retries, delay,
            )
            await asyncio.sleep(delay)
