"""Central logging configuration for the backend.

Call :func:`setup_logging` once at startup (the API lifespan does this). It
configures the ``mlr_backend`` logger tree with a console handler (and an
optional file handler), so every module's ``logging.getLogger(__name__)`` logs
actually appear. Third-party loggers (httpx, openai, pika) are left alone.
"""

from __future__ import annotations

import logging
import sys

_LOG_FORMAT = "%(asctime)s %(levelname)-7s %(name)s | %(message)s"
_DATE_FORMAT = "%H:%M:%S"


def setup_logging(level: str = "INFO", log_file: str | None = None) -> None:
    """Configure the ``mlr_backend`` logger. Idempotent."""
    resolved = getattr(logging, str(level).upper(), logging.INFO)
    logger = logging.getLogger("mlr_backend")
    logger.setLevel(resolved)
    logger.propagate = False
    formatter = logging.Formatter(_LOG_FORMAT, _DATE_FORMAT)

    has_console = any(
        isinstance(h, logging.StreamHandler) and not isinstance(h, logging.FileHandler)
        for h in logger.handlers
    )
    if not has_console:
        console = logging.StreamHandler(sys.stdout)
        console.setFormatter(formatter)
        logger.addHandler(console)

    if log_file:
        has_file = any(isinstance(h, logging.FileHandler) for h in logger.handlers)
        if not has_file:
            file_handler = logging.FileHandler(log_file, encoding="utf-8")
            file_handler.setFormatter(formatter)
            logger.addHandler(file_handler)
