"""Route the standalone extractors' recoverable failure events to the caller."""

import logging
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar

from .errors import RECOVERABLE

type FailureSink = Callable[[str, str, str | None], None]

_failure_sink: ContextVar[FailureSink | None] = ContextVar("pdf_reader_failure_sink", default=None)
_logger = logging.getLogger(__name__)


@contextmanager
def capture_failures(sink: FailureSink) -> Iterator[None]:
    token = _failure_sink.set(sink)
    try:
        yield
    finally:
        _failure_sink.reset(token)


def log_failure(stage: str, message: str, exc: BaseException | None = None) -> None:
    """Preserve the stage and error class without leaking exception data or creating a log file."""
    error_type = type(exc).__name__ if exc is not None else None
    if sink := _failure_sink.get():
        sink(stage, message, error_type)
    else:
        _logger.warning("%s | %s | %s", stage, message, error_type)


def run_continuing[T](
    stage: str, action: Callable[[], T], fallback: T, message: str | None = None
) -> T:
    """On a recoverable extractor failure, report it and continue with the supplied fallback."""
    try:
        return action()
    except RECOVERABLE as exc:
        log_failure(stage, message or stage, exc)
        return fallback
