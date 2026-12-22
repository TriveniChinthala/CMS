"""Tests for logging configuration."""

from __future__ import annotations

import logging

from mlr_backend.core.logging_config import setup_logging


def test_setup_logging_is_idempotent_and_sets_level() -> None:
    logger = logging.getLogger("mlr_backend")
    saved = list(logger.handlers)
    for handler in saved:
        logger.removeHandler(handler)
    try:
        setup_logging("DEBUG")
        setup_logging("DEBUG")  # second call must not add a duplicate handler

        consoles = [
            h
            for h in logger.handlers
            if isinstance(h, logging.StreamHandler)
            and not isinstance(h, logging.FileHandler)
        ]
        assert len(consoles) == 1
        assert logger.level == logging.DEBUG
    finally:
        for handler in list(logger.handlers):
            logger.removeHandler(handler)
        for handler in saved:
            logger.addHandler(handler)
