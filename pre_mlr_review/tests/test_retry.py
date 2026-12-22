"""Tests for the async retry helper (exponential backoff)."""

from __future__ import annotations

import mlr_backend.core.retry as retry_mod
from mlr_backend.core.retry import async_retry


async def _always_fails() -> None:
    raise RuntimeError("boom")


async def test_exponential_backoff_delays(monkeypatch) -> None:
    delays: list[float] = []

    async def fake_sleep(d: float) -> None:
        delays.append(d)

    monkeypatch.setattr(retry_mod.asyncio, "sleep", fake_sleep)

    try:
        await async_retry(
            _always_fails, retries=3, wait_seconds=1.0, backoff=2.0, what="t"
        )
    except RuntimeError:
        pass

    # 3 retries -> waits before attempts 2,3,4: 1, 2, 4 (doubling).
    assert delays == [1.0, 2.0, 4.0]


async def test_backoff_respects_max_wait(monkeypatch) -> None:
    delays: list[float] = []

    async def fake_sleep(d: float) -> None:
        delays.append(d)

    monkeypatch.setattr(retry_mod.asyncio, "sleep", fake_sleep)

    try:
        await async_retry(
            _always_fails,
            retries=4,
            wait_seconds=1.0,
            backoff=2.0,
            max_wait=3.0,
            what="t",
        )
    except RuntimeError:
        pass

    # 1, 2, 4->capped 3, 8->capped 3
    assert delays == [1.0, 2.0, 3.0, 3.0]


async def test_fixed_interval_when_backoff_one(monkeypatch) -> None:
    delays: list[float] = []

    async def fake_sleep(d: float) -> None:
        delays.append(d)

    monkeypatch.setattr(retry_mod.asyncio, "sleep", fake_sleep)

    try:
        await async_retry(_always_fails, retries=2, wait_seconds=2.0, what="t")
    except RuntimeError:
        pass

    assert delays == [2.0, 2.0]  # backoff defaults to 1.0
