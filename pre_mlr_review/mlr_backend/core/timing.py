"""Lightweight step timing for performance tracking.

A single context manager that logs how long a wrapped block took. Works around
both sync and ``await`` bodies (the awaited call runs inside the ``with``).
Timings go to the dedicated ``mlr_backend.perf`` logger so they can be filtered
or routed separately from regular application logs.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass

log = logging.getLogger("mlr_backend.perf")


@dataclass
class TimingResult:
    """Holds the wall-clock duration of a timing block in milliseconds."""

    elapsed_ms: float = 0.0


@contextmanager
def log_timing(step: str, **fields: object) -> Iterator[None]:
    """Log the wall-clock duration of the wrapped block in milliseconds.

    ``step`` names the stage (e.g. ``"extraction"``); ``fields`` are extra
    key=value context (e.g. ``review=...``, ``check=...``). The timing is logged
    even if the block raises, so failures still report how long they took.
    """
    start = time.perf_counter()
    try:
        yield
    finally:
        elapsed_ms = (time.perf_counter() - start) * 1000
        detail = "".join(f" {k}={v}" for k, v in fields.items())
        log.info("perf step=%s elapsed_ms=%.1f%s", step, elapsed_ms, detail)


@contextmanager
def capture_timing(step: str, **fields: object) -> Iterator[TimingResult]:
    """Log duration AND yield a TimingResult object populated on exit."""
    res = TimingResult()
    start = time.perf_counter()
    try:
        yield res
    finally:
        res.elapsed_ms = (time.perf_counter() - start) * 1000
        detail = "".join(f" {k}={v}" for k, v in fields.items())
        log.info("perf step=%s elapsed_ms=%.1f%s", step, res.elapsed_ms, detail)


if __name__ == "__main__":  # pragma: no cover - tiny self-check
    import logging as _logging

    _logging.basicConfig(level=_logging.INFO)
    with log_timing("demo", review="r1"):
        time.sleep(0.01)
