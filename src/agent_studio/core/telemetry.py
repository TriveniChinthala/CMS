"""Structured events and CloudWatch Embedded Metric Format samples."""

import logging
import time


def log_event(
    logger: logging.Logger,
    event: str,
    *,
    level: int = logging.INFO,
    metrics: dict[str, tuple[float, str]] | None = None,
    **fields,
) -> None:
    payload = {"event": event, "service": "agent-studio", **fields}
    if metrics:
        payload.update({name: value for name, (value, _) in metrics.items()})
        payload["_aws"] = {
            "Timestamp": time.time_ns() // 1_000_000,
            "CloudWatchMetrics": [
                {
                    "Namespace": "AgentStudio/Worker",
                    "Dimensions": [["service"]],
                    "Metrics": [
                        {"Name": name, "Unit": unit} for name, (_, unit) in metrics.items()
                    ],
                }
            ],
        }
    logger.log(level, event, extra={"fields": payload})


def log_retry_transition(logger: logging.Logger, *, delay_seconds: float | None, **fields) -> None:
    if delay_seconds is None:
        log_event(
            logger,
            "job.retries_exhausted",
            level=logging.ERROR,
            metrics={"JobsRetriesExhausted": (1, "Count")},
            **fields,
        )
    else:
        log_event(
            logger,
            "job.retry_scheduled",
            level=logging.WARNING,
            retry_delay_seconds=delay_seconds,
            metrics={
                "JobsRetryScheduled": (1, "Count"),
                "JobRetryDelay": (delay_seconds, "Seconds"),
            },
            **fields,
        )
