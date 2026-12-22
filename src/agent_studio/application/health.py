"""Read pipeline health and emit threshold alerts from an independent monitor."""

import asyncio
import logging
from collections.abc import Callable
from typing import Literal

from agent_studio.contracts.base import ContractModel
from agent_studio.core.config import WorkerHealthPolicy
from agent_studio.core.telemetry import log_event
from agent_studio.ports.job_store import JobStore

logger = logging.getLogger(__name__)


class HealthCheck(ContractModel):
    status: Literal["ok", "alert", "unavailable", "not_configured"]
    threshold: int
    count: int | None = None
    oldest_seconds: float | None = None
    error_type: str | None = None


class PipelineHealth(ContractModel):
    status: Literal["ok", "degraded"]
    checks: dict[str, HealthCheck]


def _age_check(count: int, oldest: float, threshold: int) -> HealthCheck:
    return HealthCheck(
        status="alert" if count else "ok", threshold=threshold, count=count, oldest_seconds=oldest
    )


async def _read_depth(probe: Callable[[], int] | None) -> int | None:
    return await asyncio.to_thread(probe) if probe is not None else None


def _depth_check(count: int | BaseException | None, threshold: int) -> HealthCheck:
    if count is None:
        return HealthCheck(status="not_configured", threshold=threshold)
    if isinstance(count, BaseException):
        return HealthCheck(
            status="unavailable", threshold=threshold, error_type=type(count).__name__
        )
    return HealthCheck(
        status="alert" if count >= threshold else "ok", threshold=threshold, count=count
    )


async def check_pipeline(
    store: JobStore,
    policy: WorkerHealthPolicy,
    dlq_depth: Callable[[], int] | None = None,
    *,
    completion_dlq_depth: Callable[[], int] | None = None,
) -> PipelineHealth:
    database = asyncio.to_thread(
        store.pipeline_backlog, policy.queued_age_seconds, policy.outbox_age_seconds
    )
    backlog, depth, completion_depth = await asyncio.gather(
        database,
        _read_depth(dlq_depth),
        _read_depth(completion_dlq_depth),
        return_exceptions=True,
    )

    if isinstance(backlog, BaseException):
        error = type(backlog).__name__
        queued = HealthCheck(
            status="unavailable", threshold=policy.queued_age_seconds, error_type=error
        )
        outbox = HealthCheck(
            status="unavailable", threshold=policy.outbox_age_seconds, error_type=error
        )
    else:
        queued = _age_check(
            backlog.old_queued_jobs, backlog.oldest_queued_seconds, policy.queued_age_seconds
        )
        outbox = _age_check(
            backlog.stuck_outbox_events, backlog.oldest_outbox_seconds, policy.outbox_age_seconds
        )

    checks = {
        "old_queued_jobs": queued,
        "stuck_outbox_events": outbox,
        "dlq_depth": _depth_check(depth, policy.dlq_depth_threshold),
    }
    if completion_dlq_depth is not None:
        checks["completion_dlq_depth"] = _depth_check(
            completion_depth, policy.completion_dlq_depth_threshold
        )
    degraded = any(check.status in {"alert", "unavailable"} for check in checks.values())
    return PipelineHealth(status="degraded" if degraded else "ok", checks=checks)


class PipelineHealthMonitor:
    def __init__(
        self,
        store: JobStore,
        policy: WorkerHealthPolicy,
        dlq_depth: Callable[[], int] | None = None,
        *,
        completion_dlq_depth: Callable[[], int] | None = None,
    ):
        self._store = store
        self._policy = policy
        self._dlq_depth = dlq_depth
        self._completion_dlq_depth = completion_dlq_depth
        self._active_alerts: set[str] = set()

    async def poll(self) -> PipelineHealth:
        report = await check_pipeline(
            self._store,
            self._policy,
            self._dlq_depth,
            completion_dlq_depth=self._completion_dlq_depth,
        )
        queued, outbox, dlq = (
            report.checks[key] for key in ("old_queued_jobs", "stuck_outbox_events", "dlq_depth")
        )
        readings = {
            "OldQueuedJobs": (queued.count, "Count"),
            "OldestQueuedJobAge": (queued.oldest_seconds, "Seconds"),
            "StuckOutboxEvents": (outbox.count, "Count"),
            "OldestOutboxEventAge": (outbox.oldest_seconds, "Seconds"),
            "DeadLetterQueueDepth": (dlq.count, "Count"),
        }
        completion_dlq = report.checks.get("completion_dlq_depth")
        if completion_dlq is not None:
            readings["CompletionDeadLetterQueueDepth"] = (completion_dlq.count, "Count")
        log_event(
            logger,
            "pipeline.health",
            **report.model_dump(),
            metrics={
                name: (value, unit) for name, (value, unit) in readings.items() if value is not None
            },
        )
        for name, check in report.checks.items():
            if check.status in {"alert", "ok"}:
                self._transition(name, check.status == "alert", check)
        self._transition("postgres_unavailable", queued.status == "unavailable", queued)
        self._transition("dlq_unavailable", dlq.status == "unavailable", dlq)
        if completion_dlq is not None:
            self._transition(
                "completion_dlq_unavailable", completion_dlq.status == "unavailable", completion_dlq
            )
        return report

    def _transition(self, name: str, active: bool, check: HealthCheck) -> None:
        if active == (name in self._active_alerts):
            return
        if active:
            self._active_alerts.add(name)
            log_event(
                logger,
                "pipeline.alert_raised",
                level=logging.WARNING,
                alert=name,
                **check.model_dump(),
            )
        else:
            self._active_alerts.discard(name)
            log_event(logger, "pipeline.alert_cleared", alert=name, **check.model_dump())
