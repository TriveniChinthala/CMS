"""Tests for the step-timing helper."""

from __future__ import annotations

import logging
from contextlib import contextmanager

from mlr_backend.core.timing import capture_timing, log_timing


@contextmanager
def _capture(caplog):
    """Attach caplog's handler straight to the perf logger.

    The ``mlr_backend`` tree has ``propagate=False`` once ``setup_logging`` runs,
    so root-propagation capture is unreliable; attaching directly is robust.
    """
    perf = logging.getLogger("mlr_backend.perf")
    perf.addHandler(caplog.handler)
    old_level = perf.level
    perf.setLevel(logging.INFO)
    try:
        yield
    finally:
        perf.removeHandler(caplog.handler)
        perf.setLevel(old_level)


def test_log_timing_emits_perf_line(caplog) -> None:
    with _capture(caplog):
        with log_timing("demo", review="r1"):
            pass
    msgs = [r.getMessage() for r in caplog.records]
    assert any(
        "step=demo" in m and "review=r1" in m and "elapsed_ms=" in m for m in msgs
    )


def test_log_timing_logs_even_on_exception(caplog) -> None:
    with _capture(caplog):
        try:
            with log_timing("boom"):
                raise ValueError("x")
        except ValueError:
            pass
    assert any("step=boom" in r.getMessage() for r in caplog.records)


def test_capture_timing_yields_elapsed_ms(caplog) -> None:
    import time
    with _capture(caplog):
        with capture_timing("step_capture", check="c1") as t:
            time.sleep(0.01)
    assert t.elapsed_ms >= 5.0
    assert any("step=step_capture" in r.getMessage() for r in caplog.records)
